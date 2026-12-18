import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  forwardRef,
  NotFoundException,
} from '@nestjs/common';
import * as ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';
import { NotificationService } from '../notification/notification.service';
import { prisma } from '../prisma/prisma';
import { UserService } from '../user/user.service';
import { WalletService } from '../wallet/wallet.service';
import { CreateActivityDto } from './dto/activity.dto';
import { AdminMemoDto, CreateClientHistoryDto, CreatePayoutDto, GetClientHistoryDto, TaskDto, TaskMessageDto } from './dto/task.dto';
import { TaskChatGateway } from './tasks.gateway';
import { TaskPriority, TaskStatus, ActivityType } from '../common/enums/task.enum';
import { CronJobService } from '../cronjobs/cronjob.service';
import { generateFiveUniqueRandomNumbers } from '../common/utils/utils';
import { PointsConversionUtil } from '../common/utils/points-conversion.util';

@Injectable()
export class TaskService {
  constructor(
    private walletService: WalletService,
    private gateway: TaskChatGateway,
    private notificationService: NotificationService,
    @Inject(forwardRef(() => UserService))
    private userService: UserService,
    private cronService: CronJobService,
    private pointsConversionUtil: PointsConversionUtil
  ) {}

  private buildTaskNotificationType(
    base: 'task_assigned' | 'admin_memo' | 'task_message',
    priority?: string | null,
  ): string {
    const normalized = String(priority || '').trim().toLowerCase();
    return normalized === 'high' || normalized === 'medium' || normalized === 'low'
      ? `${base}:${normalized}`
      : base;
  }

  async createTask(dto: TaskDto) {
    const assigner = await prisma.user.findUnique({
      where: { id: dto.assignerId },
      select: {
        id: true,
        roleName: true,
        firstName: true,
        lastName: true,
        username: true,
        profilePicture: true,
        profileThumb: true,
      },
    });

    if (!assigner) {
      throw new NotFoundException('Assigner not found');
    }

    if (assigner.roleName !== 'superadmin') {
      throw new ForbiddenException('Only superadmin can assign tasks');
    }

    // ✅ Validate assignment date
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const assignmentDate = new Date(dto.assignmentDate);

    if (assignmentDate < todayStart) {
      throw new BadRequestException('Assignment date cannot be in the past');
    }

    // ✅ Validate receiver (user)
    const user = await prisma.user.findUnique({
      where: { id: dto.userId },
      select: { id: true, firstName: true, roleName: true },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    if (!['superadmin', 'subadmin'].includes(user.roleName)) {
      throw new BadRequestException('Tasks can only be assigned to admins');
    }

    let create_task = await prisma.task.create({
      data: {
        title: dto.title,
        description: dto.description,
        priority: dto.priority,
        status: dto.status,
        dueDate: dto.dueDate ? new Date(dto.dueDate) : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        assignmentDate: dto.assignmentDate,
        userId: dto.userId,
        assignerId: dto.assignerId,
        assignerFirstName: assigner.firstName,
        assignerLastName: assigner.lastName || '',
        assignerUserName: assigner.username,
        isDeleted: false,
        assignTo: user.firstName,
      },
    });

    // ✅ Create initial message (system or superadmin message)
    const initialMessage = await prisma.taskMessage.create({
      data: {
        taskId: create_task.id,
        senderId: dto.assignerId, // or superadmin ID if available
        message: `Task "${create_task.title}" has been assigned.`,
      },
    });

    // 🔥 Emit task assignment to all open sessions of the assignee
    if (this.gateway?.server) {
      this.gateway.server.to(`user-${dto.userId}`).emit('taskAssigned', {
        ...create_task,
        unreadMessageCount: 1,
        hasUnreadMessages: true,
      });
      const socketId = this.gateway.getUserSocket?.(dto.userId);
      if (socketId) {
        this.gateway.server.to(socketId).emit('taskAssigned', {
          ...create_task,
          unreadMessageCount: 1,
          hasUnreadMessages: true,
        });
      }
    }

    // 🔔 Persist + push real-time notification for task assignment
    try {
      const assignerName =
        assigner.firstName?.trim() || assigner.username || 'Admin';
      await this.notificationService?.createNotification?.(
        dto.userId,
        'New Task Assigned',
        `${assignerName} assigned you a task: "${create_task.title}"`,
        this.buildTaskNotificationType('task_assigned', create_task.priority),
        undefined,
        undefined,
        {
          sender_id: assigner.id,
          photo_url: assigner.profilePicture ?? null,
          thumb_url: assigner.profileThumb ?? null,
        },
      );
    } catch (err) {
      console.error('[TaskService] Failed to create task assignment notification:', err);
    }

    return {
      create_task,
      initialMessage,
    };
  }

  async createMemo(dto: AdminMemoDto & { assignerId: number }) {
    const title = dto.title?.trim();
    if (!title) {
      throw new BadRequestException('Memo title cannot be empty');
    }

    const [sender, recipient] = await Promise.all([
      prisma.user.findUnique({
        where: { id: dto.assignerId },
        select: {
          id: true,
          roleName: true,
          firstName: true,
          lastName: true,
          username: true,
          profilePicture: true,
          profileThumb: true,
        },
      }),
      prisma.user.findUnique({
        where: { id: dto.userId },
        select: {
          id: true,
          roleName: true,
          firstName: true,
        },
      }),
    ]);

    if (!sender || !recipient) {
      throw new NotFoundException('Admin not found');
    }

    if (sender.roleName !== 'subadmin') {
      throw new ForbiddenException('Only subadmins can send memos');
    }
    const adminRoles = ['superadmin', 'subadmin'];
    if (!adminRoles.includes(recipient.roleName)) {
      throw new BadRequestException('Memos can only be sent to admins');
    }
    if (sender.id === recipient.id) {
      throw new BadRequestException('You cannot send a memo to yourself');
    }

    const description = dto.description?.trim() || undefined;
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const assignmentDate = dto.assignmentDate
      ? new Date(dto.assignmentDate)
      : now;
    if (assignmentDate < todayStart) {
      throw new BadRequestException('Assignment date cannot be in the past');
    }

    const create_task = await prisma.task.create({
      data: {
        title,
        description,
        priority: dto.priority ?? TaskPriority.LOW,
        status: dto.status ?? TaskStatus.PENDING,
        dueDate: dto.dueDate
          ? new Date(dto.dueDate)
          : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        assignmentDate,
        userId: recipient.id,
        assignerId: sender.id,
        assignerFirstName: sender.firstName,
        assignerLastName: sender.lastName || '',
        assignerUserName: sender.username,
        isDeleted: false,
        isMemo: true,
        assignTo: recipient.firstName,
      },
    });

    const initialMessage = await prisma.taskMessage.create({
      data: {
        taskId: create_task.id,
        senderId: sender.id,
        message: description || title,
      },
    });

    if (this.gateway?.server) {
      const event = {
        ...create_task,
        unreadMessageCount: 1,
        hasUnreadMessages: true,
      };
      this.gateway.server.to(`user-${recipient.id}`).emit('taskAssigned', event);
      const socketId = this.gateway.getUserSocket?.(recipient.id);
      if (socketId) {
        this.gateway.server.to(socketId).emit('taskAssigned', event);
      }
    }

    try {
      const senderName = sender.firstName?.trim() || sender.username || 'Admin';
      await this.notificationService?.createNotification?.(
        recipient.id,
        'New Admin Memo',
        `${senderName} sent you a memo: "${title}"`,
        this.buildTaskNotificationType('admin_memo', create_task.priority),
        undefined,
        undefined,
        {
          sender_id: sender.id,
          photo_url: sender.profilePicture ?? null,
          thumb_url: sender.profileThumb ?? null,
        },
      );
    } catch (err) {
      console.error('[TaskService] Failed to create admin memo notification:', err);
    }

    return { create_task, initialMessage };
  }

  async sendMessage(data: TaskMessageDto) {
    // ✅ Validate task exists
    const task = await prisma.task.findUnique({
      where: { id: data.taskId },
    });

    if (!task) {
      throw new NotFoundException('Task not found');
    }

    if (
      task.userId != null &&
      task.assignerId != null &&
      Number(task.userId) !== Number(data.senderId) &&
      Number(task.assignerId) !== Number(data.senderId)
    ) {
      throw new ForbiddenException('You are not a participant in this task chat');
    }

    // ✅ Save message
    const recipientId =
      task.userId != null && task.assignerId != null
        ? Number(task.userId) === Number(data.senderId)
          ? Number(task.assignerId)
          : Number(task.userId)
        : null;
    const isRecipientOnline = Boolean(
      recipientId && this.gateway?.getUserSocket?.(recipientId),
    );

    const newMessage = await prisma.taskMessage.create({
      data: {
        taskId: data.taskId,
        senderId: data.senderId,
        message: data.message,
        ...(isRecipientOnline ? { status: 'Delivered' } : {}),
      },
    });

    const sender = await this.userService.findUserById(data.senderId);
    const senderName = sender
      ? `${sender.firstName || ''} ${sender.lastName || ''}`.trim() || sender.username
      : 'User';

    const enrichedMessage = {
      ...newMessage,
      sender: sender
        ? {
            id: sender.id,
            firstName: sender.firstName,
            lastName: sender.lastName,
            username: sender.username,
            profilePicture: sender.profilePicture ?? null,
            profileThumb: sender.profileThumb ?? null,
            photo_url: sender.profilePicture ?? null,
            thumb_url: sender.profileThumb ?? null,
          }
        : null,
      senderName,
    };

    // 🔥 Emit to task room (real-time)
    if (this.gateway?.server) {
      this.gateway.server
        .to(`task-${data.taskId}`)
        .emit('newMessage', enrichedMessage);
      if (recipientId && recipientId !== Number(data.senderId)) {
        this.gateway.server
          .to(`user-${recipientId}`)
          .emit('taskUnreadUpdated', {
            taskId: data.taskId,
            hasUnreadMessages: true,
          });
      }
    }

    // 🔔 Notify the other participant
    try {
      if (task.userId != null && task.assignerId != null) {
        const recipientId =
          Number(task.userId) === Number(data.senderId)
            ? Number(task.assignerId)
            : Number(task.userId);
        if (recipientId && recipientId !== Number(data.senderId)) {
          const senderFirstName =
            sender?.firstName?.trim() || sender?.username || 'Someone';
          const taskTitle = String(task.title || '').trim().toUpperCase();
          const rawPreview = String(data.message || '').trim().replace(/\s+/g, ' ');
          const preview =
            rawPreview.length > 80
              ? `${rawPreview.slice(0, 80).trimEnd()}…`
              : rawPreview;
          const notifType = this.buildTaskNotificationType(
            'task_message',
            (task as { priority?: string }).priority,
          );
          const subjectLabel = (task as { isMemo?: boolean }).isMemo
            ? 'memo'
            : 'task';
          await this.notificationService?.createNotification?.(
            recipientId,
            `${senderFirstName} replied on ${subjectLabel} "${taskTitle}"`,
            preview,
            notifType,
            undefined,
            undefined,
            {
              sender_id: sender?.id ?? data.senderId,
              photo_url: sender?.profilePicture ?? null,
              thumb_url: sender?.profileThumb ?? null,
            },
          );
        }
      }
    } catch (err) {
      console.error('[TaskService] Failed to create chat notification:', err);
    }

    return enrichedMessage;
  }

  // async fetchMessages(taskId: number) {
  //   const messages = await prisma.taskMessage.findMany({
  //     where: {
  //       taskId: taskId,
  //     },
  //     orderBy: {
  //       createdAt: 'asc', // oldest → newest (chat order)
  //     },
  //   });

  //   return messages;
  // }

  async fetchMessages(taskId: number, requesterId?: number) {
    if (requesterId != null) {
      const task = await prisma.task.findUnique({
        where: { id: taskId },
        select: { id: true, userId: true, assignerId: true },
      });
      if (!task) {
        throw new NotFoundException('Task not found');
      }
      if (
        Number(task.userId) !== Number(requesterId) &&
        Number(task.assignerId) !== Number(requesterId)
      ) {
        throw new ForbiddenException('You are not a participant in this task chat');
      }
    }

    const messages = await prisma.taskMessage.findMany({
      where: {
        taskId: taskId,
      },
      orderBy: {
        createdAt: 'asc',
      },
    });

    if (requesterId != null) {
      const unreadIds = messages
        .filter(
          (m) =>
            Number(m.senderId) !== Number(requesterId) && m.status !== 'Read',
        )
        .map((m) => m.id);
      if (unreadIds.length > 0) {
        await prisma.taskMessage.updateMany?.({
          where: { id: { in: unreadIds } },
          data: { status: 'Read' },
        });
        for (const m of messages) {
          if (unreadIds.includes(m.id)) {
            m.status = 'Read';
          }
        }
        this.gateway?.server?.to(`task-${taskId}`).emit('messageStatusUpdated', {
          taskId,
          messageIds: unreadIds.map(String),
          status: 'Read',
        });
        this.gateway?.server
          ?.to(`user-${requesterId}`)
          .emit('taskUnreadUpdated', {
            taskId,
            hasUnreadMessages: false,
            unreadMessageCount: 0,
          });
      }
    }

    // Fetch sender details for each message
    const enrichedMessages = await Promise.all(
      messages.map(async (msg) => {
        const sender = await this.userService.findUserById(msg.senderId);
        const senderName = sender
          ? `${sender.firstName || ''} ${sender.lastName || ''}`.trim() || sender.username
          : 'User';

        return {
          ...msg,
          sender: sender
            ? {
                id: sender.id,
                firstName: sender.firstName,
                lastName: sender.lastName,
                username: sender.username,
                profilePicture: sender.profilePicture ?? null,
                profileThumb: sender.profileThumb ?? null,
                photo_url: sender.profilePicture ?? null,
                thumb_url: sender.profileThumb ?? null,
              }
            : null,
          senderName,
        };
      }),
    );

    return enrichedMessages;
  }

  // ✏️ Edit Message
  async editMessage(messageId: number, userId: number, message: string) {
    const existingMessage = await prisma.taskMessage.findUnique({
      where: { id: messageId },
    });

    if (!existingMessage) {
      throw new NotFoundException('Message not found');
    }

    if (existingMessage.senderId !== userId) {
      throw new ForbiddenException('You cannot edit this message');
    }

    const updatedMessage = await prisma.taskMessage.update({
      where: { id: messageId },
      data: { message },
    });

    // 🔥 Emit real-time update
    if (this.gateway?.server) {
      this.gateway.server
        .to(`task-${existingMessage.taskId}`)
        .emit('messageEdited', {
          id: String(updatedMessage.id),
          message: updatedMessage.message,
          updatedAt: new Date().toISOString(),
        });
    }

    return updatedMessage;
  }

  // 🗑 Delete Message
  async deleteMessage(messageId: string, requesterId?: number) {
    const id = Number(messageId);
    if (requesterId != null) {
      const existing = await prisma.taskMessage.findUnique({
        where: { id },
        select: { id: true, senderId: true },
      });
      if (!existing) {
        throw new NotFoundException('Message not found');
      }
      if (Number(existing.senderId) !== Number(requesterId)) {
        throw new ForbiddenException('You cannot delete this message');
      }
    }

    const existingTask = await prisma.taskMessage.delete({
      where: { id },
    });

    // 🔥 Emit real-time delete
    if (this.gateway?.server) {
      this.gateway.server
        .to(`task-${existingTask.taskId}`)
        .emit('messageDeleted', { id: String(messageId) });
    }

    return {
      message: 'Message deleted successfully',
    };
  }

  private async assertTaskParticipant(taskId: number, requesterId?: number) {
    if (requesterId == null) return;
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { id: true, userId: true, assignerId: true },
    });
    if (!task) {
      throw new NotFoundException('Task not found');
    }
    if (
      Number(task.userId) !== Number(requesterId) &&
      Number(task.assignerId) !== Number(requesterId)
    ) {
      throw new ForbiddenException('You are not a participant in this task');
    }
  }

  async updateTask(id: string, dto: TaskDto, requesterId?: number) {
    const taskId = Number(id);
    await this.assertTaskParticipant(taskId, requesterId);
    const updated = await prisma.task.update({
      where: { id: taskId },
      data: {
        title: dto.title,
        description: dto.description,
        priority: dto.priority,
        status: dto.status,
      },
    });
    if (this.gateway?.server && updated) {
      this.gateway.server.to(`user-${updated.userId}`).emit('taskUpdated', updated);
      this.gateway.server.to(`user-${updated.assignerId}`).emit('taskUpdated', updated);
    }
    return updated;
  }

  private async attachUnreadCounts<T extends { id: number }>(
    tasks: T[],
    viewerId?: number,
  ): Promise<Array<T & { unreadMessageCount: number; hasUnreadMessages: boolean }>> {
    if (!tasks.length || !viewerId) {
      return tasks.map((t) => ({
        ...t,
        unreadMessageCount: 0,
        hasUnreadMessages: false,
      }));
    }

    const taskIds = tasks.map((t) => t.id);
    const unreadMap = new Map<number, number>();

    if (typeof (prisma.taskMessage as any).groupBy === 'function') {
      const counts = await prisma.taskMessage.groupBy({
        by: ['taskId'],
        where: {
          taskId: { in: taskIds },
          senderId: { not: viewerId },
          status: { not: 'Read' },
        },
        _count: { _all: true },
      });
      for (const row of counts) {
        unreadMap.set(row.taskId, row._count?._all ?? 0);
      }
    } else if (typeof prisma.taskMessage.findMany === 'function') {
      const unreadMessages = await prisma.taskMessage.findMany({
        where: {
          taskId: { in: taskIds },
          senderId: { not: viewerId },
          status: { not: 'Read' },
        },
        select: { taskId: true },
      });
      for (const msg of unreadMessages) {
        unreadMap.set(msg.taskId, (unreadMap.get(msg.taskId) ?? 0) + 1);
      }
    }

    return tasks.map((t) => {
      const unreadMessageCount = unreadMap.get(t.id) ?? 0;
      return {
        ...t,
        unreadMessageCount,
        hasUnreadMessages: unreadMessageCount > 0,
      };
    });
  }

  async findAllTasks(requesterId?: number) {
    const tasks =
      requesterId != null
        ? await prisma.task.findMany({
            where: {
              OR: [{ assignerId: requesterId }, { userId: requesterId }],
            },
            orderBy: { createdAt: 'desc' },
          })
        : await prisma.task.findMany({ orderBy: { createdAt: 'desc' } });

    return this.attachUnreadCounts(tasks, requesterId);
  }

  async deleteTasks(id: number, requesterId?: number) {
    await this.assertTaskParticipant(id, requesterId);
    const deleted_task = await prisma.task.delete({
      where: { id },
    });

    if (this.gateway?.server && deleted_task) {
      this.gateway.server
        .to(`user-${deleted_task.userId}`)
        .emit('taskDeleted', { id: deleted_task.id });
      this.gateway.server
        .to(`user-${deleted_task.assignerId}`)
        .emit('taskDeleted', { id: deleted_task.id });
    }

    return {
      message: 'Tasks deleted successfully',
      data: deleted_task,
    };
  }

  async findTasksByUserId(userId: number, status?: TaskStatus) {
    const tasks = await prisma.task.findMany({
      where: {
        userId,
        status,
      },
      orderBy: { createdAt: 'desc' },
    });

    return this.attachUnreadCounts(tasks, userId);
  }

  async getAllPendingTaskCount(requesterId?: number) {
    const count = await prisma.task.count({
      where: {
        status: 'PENDING',
        isDeleted: false,
        ...(requesterId != null
          ? {
              OR: [{ assignerId: requesterId }, { userId: requesterId }],
            }
          : {}),
      },
    });

    return { pendingCount: count };
  }

  async logActivity(data: CreateActivityDto) {
    return prisma.activityMonitor.create({
      data: {
        type: data.type,
        actorId: data.actorId,
        actorName: data.actorName,
        actorEmail: data.actorEmail,
        metadata: data.metadata,
      },
    });
  }

  private maskEmail(email: string): string {
    if (!email || !email.includes('@')) return '[redacted]';
    const [local, domain] = email.split('@');
    if (local.length <= 2) {
      return `${local[0]}***@${domain}`;
    }
    return `${local[0]}***${local[local.length - 1]}@${domain}`;
  }

  async getRecentActivities(limit = 20) {
    let activities = await prisma.activityMonitor.findMany({
      take: limit,
      orderBy: {
        createdAt: 'desc',
      },
    });

    // If no activities recorded yet, populate from recent registered users
    if (activities.length === 0) {
      try {
        const recentUsers = await prisma.user.findMany({
          where: { isDeleted: false },
          take: limit,
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            username: true,
            firstName: true,
            email: true,
            roleName: true,
            createdAt: true,
          },
        });

        if (recentUsers.length > 0) {
          await prisma.activityMonitor.createMany({
            data: recentUsers.map((u) => ({
              type: ActivityType.user_registered,
              actorId: u.id,
              actorName: u.username || u.firstName || 'User',
              actorEmail: u.email || '',
              metadata: {
                role: u.roleName || 'client',
                label: `New ${(u.roleName || 'client').toLowerCase()} registered`,
              },
              createdAt: u.createdAt,
            })),
          });

          activities = await prisma.activityMonitor.findMany({
            take: limit,
            orderBy: {
              createdAt: 'desc',
            },
          });
        }
      } catch (backfillErr) {
        console.error('[TasksService] Failed to backfill recent activities:', backfillErr);
      }
    }

    if (!activities || activities.length === 0) {
      return [];
    }

    // Mask deleted actors for UI display while preserving raw forensic logs in database
    const actorIds = activities
      .map((a) => a.actorId)
      .filter((id): id is number => typeof id === 'number');

    if (actorIds.length > 0) {
      try {
        const users = await prisma.user.findMany({
          where: { id: { in: actorIds } },
          select: { id: true, isDeleted: true },
        });
        const userMap = new Map(users.map((u) => [u.id, u]));

        return activities.map((activity) => {
          if (!activity.actorId) return activity;
          const user = userMap.get(activity.actorId);
          const metadata = (activity.metadata || {}) as Record<string, any>;
          const shouldMaskEmail = metadata.mask_email === true;
          // If actor is soft-deleted or completely removed from User table
          if (!user || user.isDeleted) {
            const preservesActorName =
              activity.type === ActivityType.admin_account_closed ||
              activity.type === ActivityType.client_account_closed ||
              activity.type === ActivityType.client_account_banned ||
              activity.type === ActivityType.client_account_unbanned ||
              String(metadata.event || '').startsWith('client_');
            return {
              ...activity,
              actorName: preservesActorName
                ? activity.actorName
                : '[Closed Account]',
              actorEmail: activity.actorEmail ? this.maskEmail(activity.actorEmail) : '',
              isActorDeleted: true,
            };
          }
          if (shouldMaskEmail) {
            return {
              ...activity,
              actorEmail: activity.actorEmail ? this.maskEmail(activity.actorEmail) : '',
            };
          }
          return activity;
        });
      } catch (err) {
        console.error('[TasksService] Failed to check user deletion status for activities:', err);
      }
    }

    return activities;
  }

  private normalizeHandle(value?: string | null, fallback = 'User'): string {
    const cleaned = String(value || '')
      .trim()
      .replace(/^@+/, '');
    return cleaned || fallback;
  }

  private async notifyAllActiveAdmins(
    title: string,
    message: string,
    type?: string,
    data?: Record<string, unknown>,
  ) {
    try {
      const admins = await prisma.user.findMany({
        where: {
          roleName: { in: ['superadmin', 'subadmin'] },
          isDeleted: false,
        },
        select: { id: true },
      });

      await Promise.all(
        admins.map((admin) =>
          this.notificationService.createNotification(
            admin.id,
            title,
            message,
            type,
            undefined,
            undefined,
            data as any,
          ),
        ),
      );
    } catch (notifErr) {
      console.error(`[TasksService] Failed to notify admins (${type || title}):`, notifErr);
    }
  }

  async recordAdminAccountClosed(params: {
    targetAdmin: { id: number; username?: string | null; email?: string | null };
    closedBy: { id: number; username?: string | null; email?: string | null };
  }) {
    const targetHandle = this.normalizeHandle(params.targetAdmin.username, 'admin');
    const ownerHandle = this.normalizeHandle(params.closedBy.username, 'superadmin');
    const maskedEmail = this.maskEmail(params.targetAdmin.email || '');

    const activity = await this.logActivity({
      type: ActivityType.report_submitted,
      actorId: params.closedBy.id,
      actorName: ownerHandle,
      actorEmail: maskedEmail,
      metadata: {
        eventType: 'admin_account_closed',
        label: `Admin account closed: @${targetHandle}`,
        headline: `Admin account closed: @${targetHandle}`,
        subtitle: `Closed by Super Admin @${ownerHandle} · ID: ${maskedEmail}`,
        tag: { label: 'Closed', tone: 'red' },
        targetUsername: targetHandle,
        actorUsername: ownerHandle,
        maskedEmail,
      },
    });

    await this.notifyAllActiveAdmins(
      'Admin account closed',
      `@${targetHandle}'s admin access was removed by @${ownerHandle}`,
      'admin_account_closed',
    );

    return activity;
  }

  async recordClientAccountClosedByAdmin(params: {
    targetUser: { id: number; username?: string | null; email?: string | null };
    closedBy: { id: number; username?: string | null; email?: string | null };
  }) {
    const targetHandle = this.normalizeHandle(params.targetUser.username, 'user');
    const adminHandle = this.normalizeHandle(params.closedBy.username, 'admin');
    const maskedEmail = this.maskEmail(params.targetUser.email || '');

    const activity = await this.logActivity({
      type: ActivityType.report_submitted,
      actorId: params.closedBy.id,
      actorName: adminHandle,
      actorEmail: maskedEmail,
      metadata: {
        eventType: 'client_account_closed_by_admin',
        label: `Client account closed: @${targetHandle}`,
        headline: `Client account closed: @${targetHandle}`,
        subtitle: `Closed by Admin @${adminHandle} · ID: ${maskedEmail}`,
        tag: { label: 'Closed', tone: 'red' },
        targetUsername: targetHandle,
        actorUsername: adminHandle,
        maskedEmail,
      },
    });

    await this.notifyAllActiveAdmins(
      'Account closed',
      `Admin @${adminHandle} closed @${targetHandle}'s client account`,
      'client_account_closed_by_admin',
    );

    return activity;
  }

  async recordClientAccountClosedByUser(params: {
    targetUser: { id: number; username?: string | null; email?: string | null };
  }) {
    const targetHandle = this.normalizeHandle(params.targetUser.username, 'user');
    const maskedEmail = this.maskEmail(params.targetUser.email || '');

    const activity = await this.logActivity({
      type: ActivityType.report_submitted,
      actorId: undefined,
      actorName: targetHandle,
      actorEmail: maskedEmail,
      metadata: {
        eventType: 'client_account_closed_by_user',
        label: `Client account closed: @${targetHandle}`,
        headline: `Client account closed: @${targetHandle}`,
        subtitle: `Closed by the user · ID: ${maskedEmail}`,
        tag: { label: 'Closed', tone: 'gray' },
        targetUsername: targetHandle,
        maskedEmail,
      },
    });

    await this.notifyAllActiveAdmins(
      'Account closed by user',
      `@${targetHandle} closed their own client account`,
      'client_account_closed_by_user',
    );

    return activity;
  }

  async recordUserBanned(params: {
    targetUser: { id: number; username?: string | null; email?: string | null };
    bannedBy: { id: number; username?: string | null };
    reason?: string | null;
  }) {
    const targetHandle = this.normalizeHandle(params.targetUser.username, 'user');
    const adminHandle = this.normalizeHandle(params.bannedBy.username, 'admin');
    const maskedEmail = this.maskEmail(params.targetUser.email || '');
    const trimmedReason = String(params.reason || '').trim();

    const activity = await this.logActivity({
      type: ActivityType.report_submitted,
      actorId: params.bannedBy.id,
      actorName: adminHandle,
      actorEmail: maskedEmail,
      metadata: {
        eventType: 'user_banned',
        label: `Client banned: @${targetHandle}`,
        headline: `Client banned: @${targetHandle}`,
        subtitle: trimmedReason
          ? `Banned by Admin @${adminHandle} · Reason: ${trimmedReason} · ID: ${maskedEmail}`
          : `Banned by Admin @${adminHandle} · ID: ${maskedEmail}`,
        tag: { label: 'Banned', tone: 'red' },
        targetUsername: targetHandle,
        actorUsername: adminHandle,
        reason: trimmedReason || null,
        maskedEmail,
      },
    });

    await this.notifyAllActiveAdmins(
      'User banned',
      `Admin @${adminHandle} banned @${targetHandle}`,
      'admin_user_banned',
      trimmedReason ? { reason: trimmedReason } : undefined,
    );

    return activity;
  }

  async recordUserUnbanned(params: {
    targetUser: { id: number; username?: string | null; email?: string | null };
    unbannedBy: { id: number; username?: string | null };
  }) {
    const targetHandle = this.normalizeHandle(params.targetUser.username, 'user');
    const adminHandle = this.normalizeHandle(params.unbannedBy.username, 'admin');
    const maskedEmail = this.maskEmail(params.targetUser.email || '');

    const activity = await this.logActivity({
      type: ActivityType.report_submitted,
      actorId: params.unbannedBy.id,
      actorName: adminHandle,
      actorEmail: maskedEmail,
      metadata: {
        eventType: 'user_unbanned',
        label: `Client unbanned: @${targetHandle}`,
        headline: `Client unbanned: @${targetHandle}`,
        subtitle: `Unbanned by Admin @${adminHandle} · ID: ${maskedEmail}`,
        tag: { label: 'Active', tone: 'green' },
        targetUsername: targetHandle,
        actorUsername: adminHandle,
        maskedEmail,
      },
    });

    await this.notifyAllActiveAdmins(
      'User unbanned',
      `Admin @${adminHandle} restored @${targetHandle}'s access`,
      'admin_user_unbanned',
    );

    return activity;
  }

  async userRegistered(user: {
    id: number;
    name: string;
    email: string;
    role: string;
  }) {
    const actorName = this.normalizeHandle(user.name, 'User');
    const actorEmail = user.email || '';
    const role = user.role || 'client';
    const activity = await this.logActivity({
      type: ActivityType.user_registered,
      actorId: user.id,
      actorName,
      actorEmail,
      metadata: {
        role,
        label: `New ${role.toLowerCase()} registered`,
      },
    });

    // Notify all active superadmin and subadmin users
    const isClient = role.toLowerCase() === 'client';
    await this.notifyAllActiveAdmins(
      isClient ? 'New client signed up' : 'New user signed up',
      `@${actorName} created a ${role.toLowerCase()} account`,
      isClient ? 'client_signup' : 'user_signup',
    );

    return activity;
  }

  async subadminRegistered(user: {
    id: number;
    name: string;
    email: string;
    role: string;
  }) {
    const activity = await this.logActivity({
      type: ActivityType.subadmin_registered,
      actorId: user.id,
      actorName: user.name,
      actorEmail: user.email,
      metadata: {
        role: user.role, // ✅ store role here
        label: `New ${user.role.toLowerCase()} registered`, // optional readable text
      },
    });

    // Look up the invite to find who invited this subadmin
    const invite = await prisma.subAdminInvite.findFirst({
      where: { email: user.email },
      include: {
        invitedBy: {
          select: { id: true, username: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (invite?.invitedBy) {
      let notif_sub_admin = await this.notificationService.createNotification(
        invite.invitedBy.id,
        'New user Signup',
        `${user.role} account. @${user.name}`,
      );
    }

    return activity;
  }

  async deleteActivity(id: number | string) {
    return prisma.activityMonitor.delete({
      where: {
        id: Number(id),
      },
    });
  }

  async deleteAllActivities() {
    return prisma.activityMonitor.deleteMany({});
  }

  async deleteAllTasks(requesterId?: number) {
    if (requesterId != null) {
      return prisma.task.deleteMany({
        where: {
          OR: [{ assignerId: requesterId }, { userId: requesterId }],
        },
      });
    }
    return prisma.task.deleteMany({});
  }

  async rewardFirstTest(userId: number) {
    const referral = await prisma.referral.findFirst({
      where: {
        refereeId: userId,
        testRewardGiven: false,
      },
    });

    if (!referral) return;

    const claimedReferral = await prisma.referral.updateMany({
      where: {
        id: referral.id,
        testRewardGiven: false,
      },
      data: {
        status: 'FIRST_TEST_COMPLETED',
        testRewardGiven: true,
      },
    });

    if (claimedReferral.count === 0) return;

    // Referrer Bonus: 10,000 PTS into Savings Account
    const referrerPoints = 10000;
    const referrerNaira = await this.pointsConversionUtil.pointsToNaira(referrerPoints);
    await prisma.point.create({
      data: {
        userId: referral.referrerId,
        points: referrerPoints,
        reference: `POINTS_${generateFiveUniqueRandomNumbers()}`,
        type: 'referral_first_test_referrer',
        accountType: 'Savings',
      },
    });
    await this.walletService.creditWallet(
      referral.referrerId,
      referrerNaira,
      'Referral Bonus - First Test',
      'Referral Bonus - First Test',
      'Savings'
    );

    await prisma.user.update({
      where: { id: referral.referrerId },
      data: { lifetimePoints: { increment: 10000 } },
    });

    const referee = await prisma.user.findUnique({
      where: { id: referral.refereeId },
      select: { username: true },
    });

    await this.notificationService.referralFirstTestBonus(
      referral.referrerId,
      referee?.username ?? 'Your referee',
      referrerNaira,
    );
  }

  async getMyReferrals(userId: number) {
    return prisma.referral.findMany({
      where: { referrerId: userId },
      include: {
        referee: true,
      },
    });
  }

  /**
   * Returns comprehensive referral stats + list for the "Your Referrals" modal UI.
   * - status SIGNED_UP           → "pending"   (referee joined but hasn't completed a test yet)
   * - status FIRST_TEST_COMPLETED → "completed"
   *
   * Bonus amounts are converted from points using the active platform rate.
   */
  async getMyReferralSummary(userId: number) {
    const [referrerSignupBonus, referrerTestBonus] = await Promise.all([
      this.pointsConversionUtil.pointsToNaira(20000),
      this.pointsConversionUtil.pointsToNaira(10000),
    ]);

    const referrals = await prisma.referral.findMany({
      where: { referrerId: userId },
      include: {
        referee: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            username: true,
            profilePicture: true,
            createdAt: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    const list = referrals.map((r) => {
      const isCompleted = r.status === 'FIRST_TEST_COMPLETED';
      const earned =
        (r.signupRewardGiven ? referrerSignupBonus : 0) +
        (r.testRewardGiven ? referrerTestBonus : 0);
      const pending = isCompleted ? 0 : referrerTestBonus;

      return {
        id: r.id,
        status: isCompleted ? 'completed' : 'pending',
        earned,
        pending,
        joinedAt: r.createdAt,
        referee: {
          id: r.referee.id,
          firstName: r.referee.firstName,
          lastName: r.referee.lastName,
          username: r.referee.username,
          profilePicture: r.referee.profilePicture ?? null,
        },
      };
    });

    const totalReferrals = list.length;
    const totalEarned    = list.reduce((sum, r) => sum + r.earned,  0);
    const pendingBonus   = list.reduce((sum, r) => sum + r.pending, 0);
    const avgPerReferral = totalReferrals > 0
      ? Math.round(totalEarned / totalReferrals)
      : 0;

    const signupCount = referrals.filter((r) => r.signupRewardGiven).length;
    const completionCount = referrals.filter((r) => r.testRewardGiven).length;
    const signupTotal = signupCount * referrerSignupBonus;
    const completionTotal = completionCount * referrerTestBonus;

    return {
      totalReferrals,
      totalEarned,
      pendingBonus,
      avgPerReferral,
      earningsBreakdown: {
        signupBonuses: {
          count: signupCount,
          amountEach: referrerSignupBonus,
          total: signupTotal,
        },
        completionBonuses: {
          count: completionCount,
          amountEach: referrerTestBonus,
          total: completionTotal,
        },
      },
      referrals: list,
    };
  }

  async referralEarnings(userId: number) {
    const transactions = await prisma.walletTransaction.aggregate({
      where: {
        userId,
        description: {
          contains: 'Referral',
        },
      },
      _sum: {
        amount: true,
      },
    });

    return transactions._sum.amount || 0;
  }

//   async createClientHistory(payload: CreateClientHistoryDto) {
//   const { userId, type, description, submittedBy } = payload;

//   // Optional: ensure user exists (prevents orphan records)
//   const user = await prisma.user.findUnique({
//     where: { id: userId },
//     select: { id: true },
//   });

//   if (!user) {
//     throw new Error('User not found');
//   }

//   const history = await prisma.userHistory.create({
//     data: {
//       userId,
//       type,
//       description,
//       submittedBy,
//             user: {
//         connect: { id: userId },
//       },

//     },
//   });

//   return history;
// }

// async createClientHistory(payload: CreateClientHistoryDto) {
//   const { userId, type, title, description, creatorId, submittedBy } = payload;

//   return prisma.userHistory.create({
//     data: {
//       type,
//       title,
//       description,
//       submittedBy,
//       creatorId,
//       user: {
//         connect: { id: userId },
//       },
//     },
//   });
// }

async createClientHistory(payload: CreateClientHistoryDto) {
  const { userId, type, title, description, creatorId, submittedBy } = payload;

  return prisma.userHistory.create({
    data: {
      type,
      title,
      description,
      submittedBy,
      user: {
        connect: { id: userId },
      },
      creator: {
        connect: { id: creatorId },
      },
    },
  });
}

  // async getClientHistory(query: GetClientHistoryDto) {
  //   const page = Number(query.page) || 1;
  //   const limit = Number(query.limit) || 10;

  //   const skip = (page - 1) * limit;

  //   const [data, total] = await Promise.all([
  //     prisma.userHistory.findMany({
  //       where: { userId: query.userId },
  //       orderBy: { createdAt: 'desc' }, // latest first
  //       skip,
  //       take: limit,
  //     }),
  //     prisma.userHistory.count({
  //       where: { userId: query.userId },
  //     }),
  //   ]);

  //   return {
  //     data,
  //     meta: {
  //       total,
  //       page,
  //       limit,
  //       totalPages: Math.ceil(total / limit),
  //     },
  //   };
  // }

  async getClientHistory(query: GetClientHistoryDto) {
  const page = Number(query.page) || 1;
  const limit = Number(query.limit) || 10;

  const skip = (page - 1) * limit;

  const [data, total] = await Promise.all([
    prisma.userHistory.findMany({
      where: { userId: query.userId },
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit,
      include: {
        creator: {
          select: {
            firstName: true,
            lastName: true,
            username: true,
          },
        },
      },
    }),
    prisma.userHistory.count({
      where: { userId: query.userId },
    }),
  ]);

  // map response
  const formattedData = data.map((item) => ({
    ...item,
    adminDetails: item.creator
      ? {
          creatorFirstName: item.creator.firstName,
          creatorLastName: item.creator.lastName,
          creatorUserName: item.creator.username,
        }
      : null,
  }));

  return {
    data: formattedData,
    meta: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    },
  };
}

  async createUserPayout(dto: CreatePayoutDto) {
    // ✅ Validate user exists
    const user = await prisma.user.findUnique({
      where: { id: dto.userId },
      select: { id: true, firstName: true, lastName: true },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    // ✅ Enforce KYC-based withdrawal limits & ₦9,999 minimum withdrawal (SCRUM-350)
    await this.walletService.validateTransactionLimits(dto.userId, dto.amount, 'WITHDRAWAL');

    // ✅ Enforce that a single bank account number can only be linked to one active payout at a time (Option A)
    const meta = (dto.metadata || {}) as Record<string, any>;
    const destinationAccount =
      meta.accountNumber ||
      meta.destinationAccountNumber ||
      meta.account_no ||
      (dto.method === 'MONNIFY' ? dto.reference : null);

    if (destinationAccount) {
      await this.walletService.validateActiveBankAccountPayout(String(destinationAccount));
    }

    // check if reference already exists
    const existingPayout = await prisma.payout.findUnique({
      where: { reference: dto.reference },
    });

    if (existingPayout) {
      throw new BadRequestException('Reference already exists');
    }

    const payout = await prisma.payout.create({
      data: {
        userId: dto.userId,
        amount: dto.amount,
        status: 'PENDING',
        method: dto.method,
        reference: dto.reference,
        currency: dto.currency,
        provider: dto.provider,
        providerRef: dto.providerRef,
        metadata: dto.metadata,
      }
  })

  this.notificationService
    .withdrawalRequested(dto.userId, Number(dto.amount || 0))
    .catch(() => undefined);

  return payout;

  }

  async getAllPayouts() {
    return prisma.payout.findMany({
      include: {
        user: {
          select: { username: true, firstName: true, lastName: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

async getUserPayoutDetail(userId: number) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      firstName: true,
      lastName: true,
      email: true,
    },
  });

  if (!user) {
    throw new NotFoundException('User not found');
  }

  // Fetch Savings wallet transactions (quiz rewards, live quiz, referrals, ad bonuses, savings transfers/payouts)
  const savingsTransactions = await prisma.walletTransaction.findMany({
    where: {
      userId,
      OR: [
        { account_type: { equals: 'Savings', mode: 'insensitive' } },
        { rewardType: { not: null } },
        { description: { contains: 'Quiz', mode: 'insensitive' } },
        { description: { contains: 'Reward', mode: 'insensitive' } },
        { description: { contains: 'Referral', mode: 'insensitive' } },
        { description: { contains: 'Bonus', mode: 'insensitive' } },
      ],
    },
    orderBy: { createdAt: 'desc' },
  });

  const [payouts, aggregates] = await Promise.all([
    prisma.payout.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    }),

    prisma.payout.aggregate({
      where: { userId },
      _sum: {
        amount: true,
      },
      _count: {
        id: true,
      },
    }),
  ]);

  // pending amount
  const pending = await prisma.payout.aggregate({
    where: {
      userId,
      status: 'PENDING',
    },
    _sum: {
      amount: true,
    },
  });

  // Calculate total earnings from Savings transactions
  const savingsEarningsSum = savingsTransactions
    .filter(tx => {
      const type = (tx.type || '').toLowerCase();
      return (type === 'credit' || !type.includes('debit')) && tx.amount > 0;
    })
    .reduce((sum, tx) => sum + tx.amount, 0);

  const totalEarnings = savingsEarningsSum > 0 ? savingsEarningsSum : (aggregates._sum.amount || 0);

  // Total payouts count
  const savingsPayoutsCount = savingsTransactions.filter(tx => {
    const type = (tx.type || '').toLowerCase();
    const desc = (tx.description || '').toLowerCase();
    return type === 'debit' || desc.includes('withdraw') || tx.amount < 0;
  }).length;

  const totalPayouts = aggregates._count.id > 0 ? aggregates._count.id : savingsPayoutsCount;

  // Combine Payout records and Savings Wallet Transactions
  const mappedPayouts = payouts.map(p => ({
    id: p.id,
    date: p.processedAt || p.createdAt,
    amount: p.amount,
    type: 'DEBIT',
    rawType: 'DEBIT',
    method: p.method || p.provider || 'Bank Transfer',
    ref: p.reference,
    description: p.reference,
    status: p.status || 'COMPLETED',
    createdAt: p.createdAt,
  }));

  const mappedSavingsTransactions = savingsTransactions.map(tx => {
    const isDebit = (tx.type || '').toLowerCase() === 'debit' || (tx.description || '').toLowerCase().includes('withdraw') || tx.amount < 0;
    return {
      id: tx.id,
      date: tx.payment_date || tx.createdAt,
      amount: Math.abs(tx.amount),
      type: isDebit ? 'DEBIT' : 'CREDIT',
      rawType: isDebit ? 'DEBIT' : 'CREDIT',
      method: isDebit ? 'Wallet Debit' : 'Wallet Credit',
      ref: tx.reference || tx.trx_ref || tx.description || 'Savings Wallet Earning',
      description: tx.description || tx.rewardType || 'Savings Wallet Earning',
      status: tx.status || 'SUCCESS',
      createdAt: tx.createdAt,
    };
  });

  const combinedHistory = [...mappedPayouts, ...mappedSavingsTransactions].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );

  return {
    user,
    summary: {
      totalEarnings,
      pendingAmount: pending._sum.amount || 0,
      totalPayouts,
    },
    payouts: combinedHistory,
  };
}

// async exportPayoutsToPDF(userId: number, res: any) {
//   // ✅ Fetch user info
//   const user = await prisma.user.findUnique({
//     where: { id: Number(userId) },
//     select: {
//       firstName: true,
//       lastName: true,
//       email: true,
//     },
//   });

//   if (!user) {
//     throw new NotFoundException('User not found');
//   }

//   // ✅ Fetch payouts
//   const payouts = await prisma.payout.findMany({
//     where: { userId: Number(userId) },
//     orderBy: { createdAt: 'desc' },
//   });

//   // ✅ Create PDF
//   const doc = new PDFDocument({ margin: 40 });

//   // Set headers for download
//   res.setHeader(
//     'Content-Disposition',
//     `attachment; filename=payouts_${userId}.pdf`,
//   );
//   res.setHeader('Content-Type', 'application/pdf');

//   doc.pipe(res);

//   // ✅ Title
//   doc.fontSize(18).text('Payout History Report', { align: 'center' });
//   doc.moveDown();

//   // ✅ User Info
//   doc.fontSize(12).text(`Name: ${user.firstName} ${user.lastName}`);
//   doc.text(`Email: ${user.email}`);
//   doc.moveDown();

//   // ✅ Table Header
//   doc.fontSize(12).text(
//     'Reference | Amount | Currency | Status | Method | Date',
//   );
//   doc.moveDown(0.5);

//   // ✅ Payout Rows
//   payouts.forEach((payout) => {
//     doc.text(
//       `${payout.reference} | ${payout.amount} | ${payout.currency} | ${payout.status} | ${payout.method} | ${new Date(
//         payout.createdAt,
//       ).toLocaleDateString()}`,
//     );
//   });

//   doc.end();
// }

async exportPayoutsToPDF(
  userId: number,
  // res: any,
  range: 'ALL' | 'LAST_MONTH' | 'LAST_QUARTER' | 'LAST_YEAR' | 'CUSTOM' = 'ALL',
  startDate?: string,
  endDate?: string,
) {
  const user = await prisma.user.findUnique({
    where: { id: Number(userId) },
    select: {
      firstName: true,
      lastName: true,
      email: true,
    },
  });

  if (!user) {
    throw new NotFoundException('User not found');
  }

  // ✅ Handle date filtering
  let dateFilter: any = {};

  const now = new Date();

  if (range === 'LAST_MONTH') {
    const firstDay = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const lastDay = new Date(now.getFullYear(), now.getMonth(), 0);
    dateFilter = { gte: firstDay, lte: lastDay };
  }

  if (range === 'LAST_QUARTER') {
    const currentQuarter = Math.floor(now.getMonth() / 3);
    const start = new Date(now.getFullYear(), (currentQuarter - 1) * 3, 1);
    const end = new Date(now.getFullYear(), currentQuarter * 3, 0);
    dateFilter = { gte: start, lte: end };
  }

  if (range === 'LAST_YEAR') {
    const start = new Date(now.getFullYear() - 1, 0, 1);
    const end = new Date(now.getFullYear() - 1, 11, 31);
    dateFilter = { gte: start, lte: end };
  }

  if (range === 'CUSTOM' && startDate && endDate) {
    dateFilter = {
      gte: new Date(startDate),
      lte: new Date(endDate),
    };
  }

  // ✅ Fetch payouts with filter
  const payouts = await prisma.payout.findMany({
    where: {
      userId: Number(userId),
      ...(range !== 'ALL' && { createdAt: dateFilter }),
    },
    orderBy: { createdAt: 'desc' },
  });

  // ✅ Create PDF
  const doc = new PDFDocument({ margin: 40 });

  // res.setHeader(
  //   'Content-Disposition',
  //   `attachment; filename=payouts_${userId}.pdf`,
  // );
  // res.setHeader('Content-Type', 'application/pdf');



  // ✅ Title
  doc.fontSize(18).text('Payout History Report', { align: 'center' });
  doc.moveDown();

  // ✅ User Info
  doc.fontSize(12).text(`Name: ${user.firstName} ${user.lastName}`);
  doc.text(`Email: ${user.email}`);
  doc.text(`Filter: ${range}`);
  doc.moveDown();

  // ✅ Table Header (aligned columns)
  const tableTop = doc.y;

  const colX = {
    date: 40,
    amount: 120,
    method: 200,
    reference: 280,
    status: 400,
  };

  doc.font('Helvetica-Bold');
  doc.text('Date', colX.date, tableTop);
  doc.text('Amount', colX.amount, tableTop);
  doc.text('Method', colX.method, tableTop);
  doc.text('Reference', colX.reference, tableTop);
  doc.text('Status', colX.status, tableTop);

  doc.moveDown();

  doc.font('Helvetica');

  let y = doc.y;

  payouts.forEach((payout) => {
    const rowHeight = 20;

    doc.text(
      new Date(payout.createdAt).toLocaleDateString(),
      colX.date,
      y,
    );
    doc.text(`${payout.amount} ${payout.currency}`, colX.amount, y);
    doc.text(payout.method, colX.method, y);
    doc.text(payout.reference, colX.reference, y);
    doc.text(payout.status, colX.status, y);

    y += rowHeight;

    // ✅ Page break
    if (y > doc.page.height - 50) {
      doc.addPage();
      y = 50;
    }
  });

  const buffers: Buffer[] = [];

doc.on('data', buffers.push.bind(buffers));

return new Promise<Buffer>((resolve, reject) => {
  doc.on('end', () => {
    resolve(Buffer.concat(buffers));
  });

  doc.on('error', reject);

  doc.end();
});

  // doc.end();
}

async exportPayoutsToCSV(
  userId: number,
  range: 'ALL' | 'LAST_MONTH' | 'LAST_QUARTER' | 'LAST_YEAR' | 'CUSTOM' = 'ALL',
  startDate?: string,
  endDate?: string,
) {
  const user = await prisma.user.findUnique({
    where: { id: Number(userId) },
    select: {
      firstName: true,
      lastName: true,
      email: true,
    },
  });

  if (!user) {
    throw new NotFoundException('User not found');
  }

  // ✅ Date filtering (same as PDF)
  let dateFilter: any = {};
  const now = new Date();

  if (range === 'LAST_MONTH') {
    const firstDay = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const lastDay = new Date(now.getFullYear(), now.getMonth(), 0);
    dateFilter = { gte: firstDay, lte: lastDay };
  }

  if (range === 'LAST_QUARTER') {
    const currentQuarter = Math.floor(now.getMonth() / 3);
    const start = new Date(now.getFullYear(), (currentQuarter - 1) * 3, 1);
    const end = new Date(now.getFullYear(), currentQuarter * 3, 0);
    dateFilter = { gte: start, lte: end };
  }

  if (range === 'LAST_YEAR') {
    const start = new Date(now.getFullYear() - 1, 0, 1);
    const end = new Date(now.getFullYear() - 1, 11, 31);
    dateFilter = { gte: start, lte: end };
  }

  if (range === 'CUSTOM' && startDate && endDate) {
    dateFilter = {
      gte: new Date(startDate),
      lte: new Date(endDate),
    };
  }

  const payouts = await prisma.payout.findMany({
    where: {
      userId: Number(userId),
      ...(range !== 'ALL' && { createdAt: dateFilter }),
    },
    orderBy: { createdAt: 'desc' },
  });

  // ✅ CSV Header (updated columns)
  const header = 'Date,Amount,Method,Reference,Status\n';

  // ✅ Helper to escape CSV values (IMPORTANT)
  const escapeCSV = (value: any) => {
    if (value === null || value === undefined) return '';
    const str = String(value);
    return `"${str.replace(/"/g, '""')}"`;
  };

  // ✅ Rows
  const rows = payouts
    .map((p) =>
      [
        new Date(p.createdAt).toLocaleDateString(),
        `${p.amount} ${p.currency}`,
        p.method,
        p.reference,
        p.status,
      ]
        .map(escapeCSV)
        .join(','),
    )
    .join('\n');

  const csv = header + rows;

  return csv;

  // return res
  // .header(
  //   'Content-Disposition',
  //   `attachment; filename=payouts_${userId}.csv`,
  // )
  // .type('text/csv')
  // .send(csv);




  // res.setHeader(
  //   'Content-Disposition',
  //   `attachment; filename=payouts_${userId}.csv`,
  // );
  // res.setHeader('Content-Type', 'text/csv');

  // res.send(csv);
}


async exportPayoutsToExcel(
  userId: number,
  range: 'ALL' | 'LAST_MONTH' | 'LAST_QUARTER' | 'LAST_YEAR' | 'CUSTOM' = 'ALL',
  startDate?: string,
  endDate?: string,
) {
  const user = await prisma.user.findUnique({
    where: { id: Number(userId) },
    select: {
      firstName: true,
      lastName: true,
      email: true,
    },
  });

  if (!user) {
    throw new NotFoundException('User not found');
  }

  // ✅ Date filtering (same logic)
  let dateFilter: any = {};
  const now = new Date();

  if (range === 'LAST_MONTH') {
    const firstDay = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const lastDay = new Date(now.getFullYear(), now.getMonth(), 0);
    dateFilter = { gte: firstDay, lte: lastDay };
  }

  if (range === 'LAST_QUARTER') {
    const currentQuarter = Math.floor(now.getMonth() / 3);
    const start = new Date(now.getFullYear(), (currentQuarter - 1) * 3, 1);
    const end = new Date(now.getFullYear(), currentQuarter * 3, 0);
    dateFilter = { gte: start, lte: end };
  }

  if (range === 'LAST_YEAR') {
    const start = new Date(now.getFullYear() - 1, 0, 1);
    const end = new Date(now.getFullYear() - 1, 11, 31);
    dateFilter = { gte: start, lte: end };
  }

  if (range === 'CUSTOM' && startDate && endDate) {
    dateFilter = {
      gte: new Date(startDate),
      lte: new Date(endDate),
    };
  }

  const payouts = await prisma.payout.findMany({
    where: {
      userId: Number(userId),
      ...(range !== 'ALL' && { createdAt: dateFilter }),
    },
    orderBy: { createdAt: 'desc' },
  });

  // ✅ Create workbook
  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet('Payouts');

  // ✅ Title
  worksheet.mergeCells('A1:E1');
  worksheet.getCell('A1').value = 'Payout History Report';
  worksheet.getCell('A1').font = { size: 16, bold: true };

  // ✅ User info
  worksheet.addRow([]);
  worksheet.addRow([`Name: ${user.firstName} ${user.lastName}`]);
  worksheet.addRow([`Email: ${user.email}`]);
  worksheet.addRow([`Filter: ${range}`]);
  worksheet.addRow([]);

  // ✅ Table header
  const headerRow = worksheet.addRow([
    'Date',
    'Amount',
    'Method',
    'Reference',
    'Status',
  ]);

  headerRow.font = { bold: true };

  // ✅ Column widths
  worksheet.columns = [
    { key: 'date', width: 15 },
    { key: 'amount', width: 20 },
    { key: 'method', width: 20 },
    { key: 'reference', width: 30 },
    { key: 'status', width: 15 },
  ];

  // ✅ Data rows
  payouts.forEach((p) => {
    worksheet.addRow([
      new Date(p.createdAt).toLocaleDateString(),
      `${p.amount} ${p.currency}`,
      p.method,
      p.reference,
      p.status,
    ]);
  });

  // ✅ Optional: Total row
  const total = payouts.reduce((sum, p) => sum + Number(p.amount), 0);

  worksheet.addRow([]);
  const totalRow = worksheet.addRow([
    '',
    `Total: ${total}`,
    '',
    '',
    '',
  ]);
  totalRow.font = { bold: true };

  // ✅ Response headers
  // res.setHeader(
  //   'Content-Disposition',
  //   `attachment; filename=payouts_${userId}.xlsx`,
  // );

  // res.setHeader(
  //   'Content-Type',
  //   'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  // );

  // await workbook.xlsx.write(res);
  // res.end();

// await workbook.xlsx.write(res);

// return res.end();
const buffer = await workbook.xlsx.writeBuffer();

return buffer;
}

async getCronJobs() {

  let jobs = await this.cronService.getAllCronJobs();

  return jobs;

}
}
