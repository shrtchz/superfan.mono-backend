import { Prisma } from '@prisma/client';
import { AdminAccessChangeService } from './admin-access-change.service';
import { NotificationGateway } from './notification.gateway';

describe('AdminAccessChangeService', () => {
  it.each([
    { before: [1, 2], after: [1], title: 'Admin access downgraded' },
    { before: [1, 2], after: [1, 3], title: 'Admin access changed' },
  ])('uses the correct title for $title changes', async ({ before, after, title }) => {
    const tx = {
      permission: {
        findMany: jest.fn().mockResolvedValue([
          { id: 2, name: 'podcasts' },
          { id: 3, name: 'store' },
        ]),
      },
      adminAccessAudit: { create: jest.fn().mockResolvedValue({ id: 1 }) },
      user: { findMany: jest.fn().mockResolvedValue([{ id: 3 }]) },
      notification: {
        create: jest.fn(({ data }) => Promise.resolve({ id: 1, ...data })),
      },
    } as unknown as Prisma.TransactionClient;
    const service = new AdminAccessChangeService(
      {} as NotificationGateway,
    );

    const notifications = await service.record(tx, {
      target: {
        id: 12,
        firstName: 'Tunde',
        lastName: 'Akin',
        username: 'tunde',
        roleName: 'subadmin',
      },
      changedBy: {
        id: 3,
        firstName: 'Ada',
        lastName: 'Okafor',
        username: 'ada',
      },
      roleBefore: 'subadmin',
      roleAfter: 'subadmin',
      permissionsBefore: before,
      permissionsAfter: after,
      changedAt: new Date('2026-12-07T12:00:00.000Z'),
    });

    expect(notifications[0].title).toBe(title);
  });

  it('uses the Full Admin and Restricted Admin labels in the alert body', async () => {
    const tx = {
      permission: {
        findMany: jest.fn().mockResolvedValue([{ id: 2, name: 'podcasts' }]),
      },
      adminAccessAudit: { create: jest.fn().mockResolvedValue({ id: 1 }) },
      user: { findMany: jest.fn().mockResolvedValue([{ id: 3 }]) },
      notification: {
        create: jest.fn(({ data }) => Promise.resolve({ id: 1, ...data })),
      },
    } as unknown as Prisma.TransactionClient;
    const service = new AdminAccessChangeService(
      {} as NotificationGateway,
    );
    const fullPermissions = [1, 2, 3, 4, 5, 6, 7, 8, 9, 13, 14];

    const notifications = await service.record(tx, {
      target: {
        id: 12,
        firstName: 'Tunde',
        lastName: 'Akin',
        username: 'tunde',
        roleName: 'subadmin',
      },
      changedBy: {
        id: 3,
        firstName: 'Ada',
        lastName: 'Okafor',
        username: 'ada',
      },
      roleBefore: 'subadmin',
      roleAfter: 'subadmin',
      permissionsBefore: fullPermissions,
      permissionsAfter: [1, 2],
      changedAt: new Date('2026-12-07T12:00:00.000Z'),
    });

    expect(notifications[0].message).toBe(
      'Ada O. changed Tunde A. from Full Admin to Restricted Admin',
    );
  });

  it('creates one detailed high-priority alert for every super admin', async () => {
    const savedNotifications: Array<Record<string, unknown>> = [];
    const tx = {
      permission: {
        findMany: jest.fn().mockResolvedValue([{ id: 2, name: 'podcasts' }]),
      },
      adminAccessAudit: {
        create: jest.fn().mockResolvedValue({ id: 1 }),
      },
      user: {
        findMany: jest.fn().mockResolvedValue([{ id: 3 }, { id: 8 }]),
      },
      notification: {
        create: jest.fn(({ data }) => {
          savedNotifications.push(data);
          return Promise.resolve({ id: savedNotifications.length, ...data });
        }),
      },
    } as unknown as Prisma.TransactionClient;
    const gateway = {
      sendNotificationToUser: jest.fn().mockResolvedValue(undefined),
    } as unknown as NotificationGateway;
    const service = new AdminAccessChangeService(gateway);

    const notifications = await service.record(tx, {
      target: {
        id: 12,
        firstName: 'Tunde',
        lastName: 'Akin',
        username: 'tunde',
        roleName: 'subadmin',
      },
      changedBy: {
        id: 3,
        firstName: 'Ada',
        lastName: 'Okafor',
        username: 'ada',
      },
      roleBefore: 'subadmin',
      roleAfter: 'subadmin',
      permissionsBefore: [1],
      permissionsAfter: [1, 2],
      changedAt: new Date('2026-12-07T12:00:00.000Z'),
    });

    expect(notifications).toHaveLength(2);
    expect(savedNotifications.map((notification) => notification.userId)).toEqual([
      3, 8,
    ]);
    expect(savedNotifications[0]).toMatchObject({
      title: 'Admin access upgraded',
      message: 'Ada O. changed Tunde A. from Restricted Admin to Restricted Admin',
      type: 'admin_access_upgraded:high',
      data: {
        target_admin_id: 12,
        changed_by_id: 3,
        permissions_added: [2],
        permissions_removed: [],
        permissions_added_names: ['podcasts'],
      },
    });
    expect(tx.adminAccessAudit.create).toHaveBeenCalledTimes(1);
  });

  it('uses explicit admin/owner usernames when an admin account is closed', async () => {
    const savedNotifications: Array<Record<string, unknown>> = [];
    const tx = {
      permission: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      adminAccessAudit: {
        create: jest.fn().mockResolvedValue({ id: 1 }),
      },
      user: {
        findMany: jest.fn().mockResolvedValue([{ id: 3 }]),
      },
      notification: {
        create: jest.fn(({ data }) => {
          savedNotifications.push(data);
          return Promise.resolve({ id: savedNotifications.length, ...data });
        }),
      },
    } as unknown as Prisma.TransactionClient;
    const service = new AdminAccessChangeService({} as NotificationGateway);

    await service.record(tx, {
      target: {
        id: 12,
        firstName: 'Tunde',
        lastName: 'Akin',
        username: 'tunde',
        roleName: 'subadmin',
      },
      changedBy: {
        id: 3,
        firstName: 'Ada',
        lastName: 'Okafor',
        username: 'ada',
      },
      roleBefore: 'subadmin',
      roleAfter: 'deleted',
      permissionsBefore: [1],
      permissionsAfter: [],
      changedAt: new Date('2026-12-07T12:00:00.000Z'),
      accountClosed: true,
    });

    expect(savedNotifications[0]).toMatchObject({
      title: 'Admin account closed',
      message: "@tunde's admin access was removed by @ada",
      type: 'admin_access_downgraded:high',
      data: {
        target_username: 'tunde',
        changed_by_username: 'ada',
        account_closed: true,
        account_type: 'admin',
      },
    });
  });
});
