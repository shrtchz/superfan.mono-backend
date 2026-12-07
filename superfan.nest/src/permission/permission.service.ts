import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  AssignPermissionsToSubAdminDto,
  CreatePermissionDto,
  GetRolePermissionsDto,
  RemovePermissionsToSubAdminDto,
  UpdateSubAdminPermissionsDto,
} from './permission.dto';
import { prisma } from '../prisma/prisma';
import { AdminAccessChangeService } from '../notification/admin-access-change.service';

@Injectable()
export class PermissionService {
  constructor(
    private readonly accessChangeService: AdminAccessChangeService,
  ) {}

  async createPermissions(dto: CreatePermissionDto[]) {
    return prisma.permission.createMany({
      data: dto,
      skipDuplicates: true, // prevents error if name already exists
    });
  }

  private async savePermissions(
    subAdminId: number,
    changedById: number,
    requestedPermissionIds: number[],
    mode: 'add' | 'remove' | 'replace',
  ) {
    const permissionIds = [...new Set(requestedPermissionIds)];
    const result = await prisma.$transaction(async (tx) => {
      const subAdmin = await tx.subAdmin.findUnique({
        where: { userId: subAdminId },
        include: { user: true },
      });
      if (!subAdmin) {
        throw new NotFoundException('SubAdmin not found');
      }

      const targetUser = subAdmin.user;
      if (
        targetUser.roleName.toLowerCase() === 'superadmin' ||
        targetUser.roleName.toLowerCase() === 'admin'
      ) {
        throw new ForbiddenException('The platform Owner cannot be edited');
      }

      const changedBy = await tx.user.findUnique({
        where: { id: changedById },
        select: { id: true, firstName: true, lastName: true, username: true },
      });
      if (!changedBy) {
        throw new NotFoundException('Changing admin not found');
      }

      const currentRows = await tx.subAdminPermission.findMany({
        where: { subAdminId: subAdmin.id },
        select: { permissionId: true },
      });
      const permissionsBefore = currentRows.map((row) => row.permissionId);
      let permissionsAfter: number[];

      if (mode === 'add') {
        const validPermissions = await tx.permission.findMany({
          where: { id: { in: permissionIds } },
          select: { id: true },
        });
        if (validPermissions.length !== permissionIds.length) {
          throw new BadRequestException('One or more permissions are invalid');
        }
        permissionsAfter = [...new Set([...permissionsBefore, ...permissionIds])];
      } else if (mode === 'remove') {
        const removedSet = new Set(permissionIds);
        permissionsAfter = permissionsBefore.filter((id) => !removedSet.has(id));
      } else {
        const validPermissions = await tx.permission.findMany({
          where: { id: { in: permissionIds } },
          select: { id: true },
        });
        if (validPermissions.length !== permissionIds.length) {
          throw new BadRequestException('One or more permissions are invalid');
        }
        permissionsAfter = permissionIds;
      }

      const beforeSet = new Set(permissionsBefore);
      const afterSet = new Set(permissionsAfter);
      const added = permissionsAfter.filter((id) => !beforeSet.has(id));
      const removed = permissionsBefore.filter((id) => !afterSet.has(id));

      if (added.length || removed.length) {
        await tx.subAdminPermission.deleteMany({
          where: { subAdminId: subAdmin.id },
        });
        if (permissionsAfter.length) {
          await tx.subAdminPermission.createMany({
            data: permissionsAfter.map((permissionId) => ({
              subAdminId: subAdmin.id,
              permissionId,
            })),
            skipDuplicates: true,
          });
        }
      }

      const notifications = await this.accessChangeService.record(tx, {
        target: {
          id: targetUser.id,
          firstName: targetUser.firstName,
          lastName: targetUser.lastName,
          username: targetUser.username,
          roleName: targetUser.roleName,
        },
        changedBy,
        roleBefore: targetUser.roleName,
        roleAfter: targetUser.roleName,
        permissionsBefore,
        permissionsAfter,
        changedAt: new Date(),
      });

      return { subAdminDbId: subAdmin.id, permissionsAfter, notifications };
    });

    await this.accessChangeService.publish(result.notifications);
    return result;
  }

  async assignPermissionsToSubAdmin(
    dto: AssignPermissionsToSubAdminDto,
    changedById: number,
  ) {
    const result = await this.savePermissions(
      dto.subAdminId,
      changedById,
      dto.permissionIds,
      'add',
    );
    return {
      message: 'Permissions assigned successfully',
      subAdminId: result.subAdminDbId,
      assignedPermissions: dto.permissionIds,
    };
  }

  async removePermissionsFromSubAdmin(
    dto: RemovePermissionsToSubAdminDto,
    changedById: number,
  ) {
    const result = await this.savePermissions(
      dto.subAdminId,
      changedById,
      dto.permissionIds,
      'remove',
    );
    return {
      message: 'Permissions removed successfully',
      subAdminId: result.subAdminDbId,
      removedPermissions: dto.permissionIds,
    };
  }

  async updateSubAdminPermissions(
    dto: UpdateSubAdminPermissionsDto,
    changedById: number,
  ) {
    const result = await this.savePermissions(
      dto.subAdminId,
      changedById,
      dto.permissionIds,
      'replace',
    );
    return {
      message: 'Permissions updated successfully',
      subAdminId: result.subAdminDbId,
      permissions: result.permissionsAfter,
    };
  }

  async getUserPermissions(userId: number) {
    try {
      const subAdmin = await prisma.subAdmin.findUnique({
        where: {
          userId: Number(userId),
        },
        include: {
          subAdminPermissions: {
            include: {
              permission: true,
            },
          },
        },
      });

      if (!subAdmin) {
        return [];
      }

      // Extract permissions (subadmins never receive 'home' permission)
      const permissions = subAdmin.subAdminPermissions
        .map((sp) => sp.permission)
        .filter((p) => p && p.name !== 'home' && p.id !== 31);

      return permissions;
    } catch (error) {
      throw new Error(`Failed to fetch user permissions: ${error}`);
    }
  }

  async getRolePermissions(dto: GetRolePermissionsDto) {
    const role = await prisma.role.findFirst({
      where: { name: dto.roleName },
      include: {
        permissions: {
          include: {
            permission: true,
          },
        },
      },
    });

    if (!role) {
      throw new NotFoundException('Role not found');
    }

    return role.permissions.map((p) => p.permission.name);
  }

  async getPermissions() {
    try {
      const permissions = await prisma.permission.findMany();

      return {
        message: 'Permissions fetched successfully',
        data: permissions,
      };
    } catch (error) {
      throw error;
    }
  }
}
