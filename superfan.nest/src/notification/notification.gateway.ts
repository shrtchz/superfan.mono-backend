import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { authenticateSocketClient } from '../common/utils/ws-auth.util';
import type { AccountBannedPayload } from '../common/auth/account-ban';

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
export class NotificationGateway
  implements OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  server: Server;

  private clients: Map<string, string> = new Map(); // userId -> socketId

  async handleConnection(client: Socket) {
    const user = await authenticateSocketClient(client);
    if (user) {
      this.registerUser(user.id, client);
      console.log(`Client connected: ${client.id} (user ${user.id})`);
    } else {
      console.log(`Unauthenticated client connected: ${client.id}`);
    }
  }

  handleDisconnect(client: Socket) {
    const userId = client.data?.userId;
    if (userId && this.clients.get(String(userId)) === client.id) {
      this.clients.delete(String(userId));
    }
    console.log(`Client disconnected: ${client.id}`);
  }

  registerUser(userId: number | string, client: Socket) {
    this.clients.set(String(userId), client.id);
    client.join(`notif-user-${userId}`);
  }

  sendNotificationToUser(userId: number | string, notification: any) {
    if (!this.server) return;
    this.server.to(`notif-user-${userId}`).emit('notification', notification);
  }

  /**
   * Immediately push an account-banned event to every live socket belonging to
   * the user and close those sockets. The short delay after emit lets the
   * Socket.IO write flush before the transport closes.
   */
  kickUserForBan(
    userId: number | string,
    payload: Record<string, unknown> | AccountBannedPayload,
  ): number {
    if (!this.server) return 0;

    const targetId = String(userId);
    const sockets = new Set<Socket>();

    for (const socket of this.server.sockets?.sockets?.values?.() ?? []) {
      if (
        socket.data?.userId != null &&
        String(socket.data.userId) === targetId
      ) {
        sockets.add(socket);
      }
    }

    const roomNames = [
      `notif-user-${targetId}`,
      `user_${targetId}`,
      `user-${targetId}`,
    ];
    for (const roomName of roomNames) {
      const room = this.server.sockets?.adapter?.rooms?.get(roomName);
      if (!room) continue;
      for (const socketId of room) {
        const socket = this.server.sockets.sockets.get(socketId);
        if (socket) sockets.add(socket);
      }
    }

    for (const socket of sockets) {
      try {
        socket.emit('account:banned', payload);
      } catch {
        // socket may already be closing
      }
      setTimeout(() => {
        try {
          if (socket.connected) socket.disconnect(true);
        } catch {
          // already disconnected
        }
      }, 150);
    }

    this.clients.delete(targetId);
    return sockets.size;
  }

  sendVersusEvent(userIds: (number | string)[], event: string, payload: any) {
    if (!this.server) return;
    const seen = new Set<string>();
    for (const uid of userIds) {
      const key = String(uid);
      if (seen.has(key)) continue;
      seen.add(key);
      // Emit to the user's room so all open tabs/devices receive the event
      this.server.to(`notif-user-${key}`).emit(event, payload);
    }
  }

  broadcastVersusEvent(event: string, payload: any) {
    if (!this.server) return;
    this.server.emit(event, payload);
  }

  sendQuizEvent(userIds: (number | string)[], event: string, payload: any) {
    if (!this.server) return;
    for (const uid of userIds) {
      const socketId = this.clients.get(String(uid));
      if (socketId) {
        this.server.to(socketId).emit(event, payload);
      }
    }
  }

  broadcastToQuizSession(sessionId: string, event: string, payload: any) {
    if (!this.server) return;
    this.server.to(`quiz_session_${sessionId}`).emit(event, payload);
  }

  broadcastNotification(notification: any) {
    this.server.emit('notification', notification);
  }

  /**
   * Send notification to all connected users (broadcast)
   */
  sendNotificationToAllUsers(notification: any) {
    this.server.emit('push-notification', notification);
  }

  @SubscribeMessage('register')
  handleRegister(
    @MessageBody() _userId: number | string,
    @ConnectedSocket() client: Socket,
  ) {
    const verifiedUserId = client.data?.userId;
    if (!verifiedUserId) {
      return { status: 'error', error: 'Unauthorized: authentication required' };
    }
    this.registerUser(verifiedUserId, client);
    return { status: 'success', userId: verifiedUserId };
  }

  @SubscribeMessage('quiz:join_session')
  handleJoinQuizSession(
    @MessageBody() data: { sessionId: string; userId?: number | string },
    @ConnectedSocket() client: Socket,
  ) {
    if (data?.sessionId) {
      client.join(`quiz_session_${data.sessionId}`);
      const verifiedUserId = client.data?.userId;
      if (verifiedUserId) {
        this.registerUser(verifiedUserId, client);
      }
    }
  }

  @SubscribeMessage('quiz:leave_session')
  handleLeaveQuizSession(
    @MessageBody() data: { sessionId: string },
    @ConnectedSocket() client: Socket,
  ) {
    if (data?.sessionId) {
      client.leave(`quiz_session_${data.sessionId}`);
    }
  }
}
