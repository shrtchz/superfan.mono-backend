import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PERMISSION_KEY } from '../decorators/permission.decorator';
import { prisma } from '../../prisma/prisma';

@Injectable()
export class PermissionGuard implements CanActivate {
  constructor(
    private reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>('isPublic', [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      return true;
    }

    const requiredPermissions =
      this.reflector.getAllAndOverride<string[]>(PERMISSION_KEY, [
        context.getHandler(),
        context.getClass(),
      ]);

    if (!requiredPermissions) return true;

    const request = context.switchToHttp().getRequest();
    if (request.isInternalService) {
      return true;
    }
    const user = request.user;

    if (!user) {
      throw new ForbiddenException('User not authenticated');
    }

    const roleName = user.roleName;

    // ✅ SUPERADMIN BYPASS
    if (roleName === 'superadmin') {
      return true;
    }

    let userPermissions: string[] = [];

    if (roleName === 'subadmin') {
      const subAdmin = await prisma.subAdmin.findUnique({
        where: { userId: user.id },
        include: {
          subAdminPermissions: {
            include: {
              permission: true,
            },
          },
        },
      });
      userPermissions =
        subAdmin?.subAdminPermissions
          .map((sp) => sp.permission?.name)
          .filter((name): name is string => Boolean(name) && name !== 'home') || [];
    } else {
      const role = await prisma.role.findFirst({
        where: { name: roleName },
        include: {
          permissions: {
            include: {
              permission: true,
            },
          },
        },
      });

      if (!role) {
        throw new ForbiddenException('Role not found');
      }

      userPermissions = role.permissions.map(
        (rp) => rp.permission.name,
      );
    }

    const PERMISSION_ALIASES: Record<string, string[]> = {
      manage_admins: ['manage_admins', 'admins'],
      admins: ['admins', 'manage_admins'],
    };

    const hasPermission = requiredPermissions.every((perm) => {
      const accepted = PERMISSION_ALIASES[perm] ?? [perm];
      return accepted.some((candidate) => userPermissions.includes(candidate));
    });

    if (!hasPermission) {
      throw new ForbiddenException(
        'You do not have permission to access this resource',
      );
    }

    return true;
  }
}