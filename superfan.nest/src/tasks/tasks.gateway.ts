import { Optional } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';

import { Server, Socket } from 'socket.io';
import { Role } from '../common/enums/role.enum';
import { authenticateSocketClient } from '../common/utils/ws-auth.util';
import { NotificationService } from '../notification/notification.service';
import { prisma } from '../prisma/prisma';

const SOCKET_CORS_ORIGINS = [
  'http://localhost:9050',
  'http://localhost:9090',
  'https://api.superfan.ng',
  'https://manager.superfan.ng',
  'https://superfan.ng',
  'https://superfan-admin.vercel.app',
  'https://superfan-client.vercel.app',
  'https://sn1.superfan.ng',
  'https://s1.superfan.ng',
  'https://sg1.superfan.ng',
  'https://sa1.superfan.ng',
  'https://sq1.superfan.ng',
];

@WebSocketGateway({
  cors: {
    origin: SOCKET_CORS_ORIGINS,
    credentials: true,
  },
  path: '/api/v1/socket.io',
})
export class TaskChatGateway
  implements OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  server: Server;

  constructor(
    @Optional() private readonly notificationService?: NotificationService,
  ) {}

  private users = new Map<number, string>(); // userId -> socketId

  private isAdmin(client: Socket): boolean {
    const roleName = client.data?.roleName;
    return roleName === Role.superadmin || roleName === Role.subadmin;
  }

  private async canAccessTask(client: Socket, taskId: number): Promise<boolean> {
    const userId = Number(client.data?.userId);
    if (!Number.isFinite(userId) || userId <= 0) return false;
    if (!Number.isFinite(taskId) || taskId <= 0) return false;

    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { userId: true, assignerId: true },
    });
    return Boolean(
      task &&
        (Number(task.userId) === userId || Number(task.assignerId) === userId),
    );
  }

  private isUserOnline(userId: number): boolean {
    if (this.users.has(userId)) return true;
    const roomSize =
      this.server?.sockets?.adapter?.rooms?.get(`user-${userId}`)?.size ?? 0;
    return roomSize > 0;
  }

  private async markMessagesReadForUser(taskId: number, readerId: number) {
    const unread = await prisma.taskMessage.findMany({
      where: {
        taskId,
        senderId: { not: readerId },
        status: { not: 'Read' },
      },
      select: { id: true },
    });
    if (unread.length === 0) return;

    const messageIds = unread.map((m) => m.id);
    await prisma.taskMessage.updateMany({
      where: { id: { in: messageIds } },
      data: { status: 'Read' },
    });
    this.server?.to(`task-${taskId}`).emit('messageStatusUpdated', {
      taskId,
      messageIds: messageIds.map(String),
      status: 'Read',
    });
    this.server?.to(`user-${readerId}`).emit('taskUnreadUpdated', {
      taskId,
      hasUnreadMessages: false,
      unreadMessageCount: 0,
    });
  }

  // 🔌 When user connects
  async handleConnection(client: Socket) {
    const user = await authenticateSocketClient(client);

    if (user) {
      this.users.set(user.id, client.id);
      client.join(`user-${user.id}`);
      console.log(`User ${user.id} connected`);

      // Mark any pending "Sent" messages addressed to this user as "Delivered"
      try {
        const pendingMessages = await prisma.taskMessage.findMany({
          where: {
            status: 'Sent',
            senderId: { not: user.id },
            task: {
              OR: [{ userId: user.id }, { assignerId: user.id }],
            },
          },
          select: { id: true, taskId: true },
        });
        if (pendingMessages.length > 0) {
          const ids = pendingMessages.map((m) => m.id);
          await prisma.taskMessage.updateMany({
            where: { id: { in: ids } },
            data: { status: 'Delivered' },
          });
          const byTask = new Map<number, string[]>();
          for (const m of pendingMessages) {
            const list = byTask.get(m.taskId) ?? [];
            list.push(String(m.id));
            byTask.set(m.taskId, list);
          }
          for (const [taskId, messageIds] of byTask.entries()) {
            this.server?.to(`task-${taskId}`).emit('messageStatusUpdated', {
              taskId,
              messageIds,
              status: 'Delivered',
            });
          }
        }
      } catch (err) {
        console.error('[TaskChatGateway] Failed to mark messages Delivered:', err);
      }
    }
  }

  // ❌ When user disconnects
  handleDisconnect(client: Socket) {
    for (const [userId, socketId] of this.users.entries()) {
      if (socketId === client.id) {
        this.users.delete(userId);
        console.log(`User ${userId} disconnected`);
        break;
      }
    }
  }

  // 🏠 Join a task room
  @SubscribeMessage('joinTaskRoom')
  async joinTaskRoom(
    @MessageBody() data: { taskId: number },
    @ConnectedSocket() client: Socket,
  ) {
    const taskId = Number(data.taskId);
    if (!(await this.canAccessTask(client, taskId))) {
      return { status: 'error', error: 'Unauthorized' };
    }
    const room = `task-${taskId}`;
    client.join(room);

    const verifiedUserId = Number(client.data?.userId);
    if (Number.isFinite(verifiedUserId) && verifiedUserId > 0) {
      await this.markMessagesReadForUser(taskId, verifiedUserId).catch(() => undefined);
    }

    try {
      const messages = await prisma.taskMessage.findMany({
        where: { taskId },
        orderBy: { createdAt: 'asc' },
      });

      const enrichedMessages = await Promise.all(
        messages.map(async (msg) => {
          const sender = await prisma.user.findUnique({
            where: { id: msg.senderId },
            select: {
              id: true,
              firstName: true,
              lastName: true,
              username: true,
              profilePicture: true,
              profileThumb: true,
            },
          });

          const senderName = sender
            ? `${sender.firstName || ''} ${sender.lastName || ''}`.trim() || sender.username
            : 'User';

          return {
            ...msg,
            sender: sender
              ? {
                  ...sender,
                  photo_url: sender.profilePicture ?? null,
                  thumb_url: sender.profileThumb ?? null,
                }
              : null,
            senderName,
          };
        }),
      );

      client.emit('taskMessages', enrichedMessages);
    } catch (err) {
      console.error('[TaskChatGateway] Error fetching room messages on join:', err);
    }

    return { message: `Joined room ${room}` };
  }

  // 🚪 Leave a task room
  @SubscribeMessage('leaveTaskRoom')
  async leaveTaskRoom(
    @MessageBody() data: { taskId: number },
    @ConnectedSocket() client: Socket,
  ) {
    const taskId = Number(data.taskId);
    const room = `task-${taskId}`;
    client.leave(room);

    return { message: `Left room ${room}` };
  }

  // ✍️ User starts typing
  @SubscribeMessage('startTyping')
  async handleStartTyping(
    @MessageBody()
    data: {
      taskId: number;
      userId?: number;
    },
    @ConnectedSocket() client: Socket,
  ) {
    const verifiedUserId = Number(client.data?.userId);
    if (!Number.isFinite(verifiedUserId) || verifiedUserId <= 0) return;
    const taskId = Number(data.taskId);
    if (!(await this.canAccessTask(client, taskId))) return;

    const room = `task-${taskId}`;

    // Emit to everyone in the room except sender
    client.to(room).emit('userTyping', {
      userId: verifiedUserId,
      isTyping: true,
    });
  }

  // 🛑 User stops typing
  @SubscribeMessage('stopTyping')
  async handleStopTyping(
    @MessageBody()
    data: {
      taskId: number;
      userId?: number;
    },
    @ConnectedSocket() client: Socket,
  ) {
    const verifiedUserId = Number(client.data?.userId);
    if (!Number.isFinite(verifiedUserId) || verifiedUserId <= 0) return;
    const taskId = Number(data.taskId);
    if (!(await this.canAccessTask(client, taskId))) return;

    const room = `task-${taskId}`;

    client.to(room).emit('userTyping', {
      userId: verifiedUserId,
      isTyping: false,
    });
  }

  @SubscribeMessage('markTaskMessagesRead')
  async handleMarkRead(
    @MessageBody() data: { taskId: number },
    @ConnectedSocket() client: Socket,
  ) {
    const taskId = Number(data?.taskId);
    const verifiedUserId = Number(client.data?.userId);
    if (!Number.isFinite(verifiedUserId) || verifiedUserId <= 0) {
      return { status: 'error', error: 'Unauthorized' };
    }
    if (!(await this.canAccessTask(client, taskId))) {
      return { status: 'error', error: 'Forbidden' };
    }
    await this.markMessagesReadForUser(taskId, verifiedUserId);
    return { status: 'ok' };
  }

  // 💬 Send message
  @SubscribeMessage('sendMessage')
  async sendMessage(
    @MessageBody()
    data: {
      taskId: number;
      senderId?: number;
      message: string;
    },
    @ConnectedSocket() client: Socket,
  ) {
    const taskId = Number(data.taskId);
    const senderId = Number(client.data?.userId);
    if (!Number.isFinite(senderId) || senderId <= 0) {
      return { status: 'error', error: 'Unauthorized: authentication required' };
    }
    if (!(await this.canAccessTask(client, taskId))) {
      return { status: 'error', error: 'Forbidden' };
    }

    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: {
        title: true,
        userId: true,
        assignerId: true,
        priority: true,
        isMemo: true,
      },
    });
    const recipientId = task
      ? Number(task.userId) === senderId
        ? Number(task.assignerId)
        : Number(task.userId)
      : null;
    const initialStatus =
      recipientId && this.isUserOnline(recipientId) ? 'Delivered' : 'Sent';

    // ✅ Save to DB
    const newMessage = await prisma.taskMessage.create({
      data: {
        taskId,
        senderId,
        message: data.message,
        status: initialStatus,
      },
    });

    const sender = await prisma.user.findUnique({
      where: { id: senderId },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        username: true,
        profilePicture: true,
        profileThumb: true,
      },
    });

    const senderName = sender
      ? `${sender.firstName || ''} ${sender.lastName || ''}`.trim() || sender.username
      : 'User';

    const enrichedMessage = {
      ...newMessage,
      sender: sender
        ? {
            ...sender,
            photo_url: sender.profilePicture ?? null,
            thumb_url: sender.profileThumb ?? null,
          }
        : null,
      senderName,
    };

    // 📡 Emit to room
    this.server.to(`task-${taskId}`).emit('newMessage', enrichedMessage);
    if (recipientId && recipientId !== senderId) {
      this.server.to(`user-${recipientId}`).emit('taskUnreadUpdated', {
        taskId,
        hasUnreadMessages: true,
      });
    }

    // 🔔 Notify the other participant
    try {
      if (task && recipientId && recipientId !== senderId) {
        const senderFirstName =
          sender?.firstName?.trim() || sender?.username || 'Someone';
        const taskTitle = String(task.title || '').trim().toUpperCase();
        const rawPreview = String(data.message || '').trim().replace(/\s+/g, ' ');
        const preview =
          rawPreview.length > 80
            ? `${rawPreview.slice(0, 80).trimEnd()}…`
            : rawPreview;
        const priority = String((task as { priority?: string }).priority || '').toLowerCase();
        const notifType =
          priority === 'high' || priority === 'medium' || priority === 'low'
            ? `task_message:${priority}`
            : 'task_message';
        const subjectLabel = task.isMemo ? 'memo' : 'task';
        await this.notificationService?.createNotification?.(
          recipientId,
          `${senderFirstName} replied on ${subjectLabel} "${taskTitle}"`,
          preview,
          notifType,
        );
      }
    } catch (err) {
      console.error('[TaskChatGateway] Failed to create chat notification:', err);
    }

    return enrichedMessage;
  }

  // ✏️ Edit message via socket
  @SubscribeMessage('editMessage')
  async handleEditMessage(
    @MessageBody()
    data: {
      taskId: number;
      messageId: number | string;
      message: string;
      updatedAt?: string;
    },
    @ConnectedSocket() client: Socket,
  ) {
    const taskId = Number(data.taskId);
    const messageId = Number(data.messageId);
    const verifiedUserId = Number(client.data?.userId);
    if (!Number.isFinite(verifiedUserId) || verifiedUserId <= 0) {
      return { status: 'error', error: 'Unauthorized: authentication required' };
    }

    if (!(await this.canAccessTask(client, taskId))) {
      return { status: 'error', error: 'Forbidden' };
    }

    if (Number.isFinite(messageId) && messageId > 0 && data.message) {
      try {
        const existing = await prisma.taskMessage.findUnique({
          where: { id: messageId },
          select: { senderId: true },
        });
        if (!existing) {
          return { status: 'error', error: 'Message not found' };
        }
        if (existing.senderId !== verifiedUserId) {
          return { status: 'error', error: 'Forbidden' };
        }
        await prisma.taskMessage.update({
          where: { id: messageId },
          data: { message: data.message },
        });
      } catch (err) {
        console.error('[TaskChatGateway] Error updating message in DB:', err);
      }
    }

    const payload = {
      id: String(data.messageId),
      message: data.message,
      updatedAt: data.updatedAt || new Date().toISOString(),
    };

    client.to(`task-${taskId}`).emit('messageEdited', payload);
    return payload;
  }

  // 🗑 Delete message via socket
  @SubscribeMessage('deleteMessage')
  async handleDeleteMessage(
    @MessageBody()
    data: {
      taskId: number;
      messageId: number | string;
    },
    @ConnectedSocket() client: Socket,
  ) {
    const taskId = Number(data.taskId);
    const messageId = Number(data.messageId);
    const verifiedUserId = Number(client.data?.userId);
    if (!Number.isFinite(verifiedUserId) || verifiedUserId <= 0) {
      return { status: 'error', error: 'Unauthorized: authentication required' };
    }

    if (!(await this.canAccessTask(client, taskId))) {
      return { status: 'error', error: 'Forbidden' };
    }

    if (Number.isFinite(messageId) && messageId > 0) {
      try {
        const existing = await prisma.taskMessage.findUnique({
          where: { id: messageId },
          select: { senderId: true },
        });
        if (existing && existing.senderId !== verifiedUserId) {
          return { status: 'error', error: 'Forbidden' };
        }
        await prisma.taskMessage.delete({
          where: { id: messageId },
        });
      } catch (err) {
        // May already be deleted by REST endpoint
      }
    }

    const payload = {
      id: String(data.messageId),
    };

    client.to(`task-${taskId}`).emit('messageDeleted', payload);
    return payload;
  }

  getUserSocket(userId: number) {
    return this.users.get(userId);
  }
}
