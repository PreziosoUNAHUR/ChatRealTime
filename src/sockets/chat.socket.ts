import { Server, Socket } from 'socket.io';
import { prisma } from '../lib/prisma';
import { authorizeRoomAccess } from '../services/room-auth.service';
import {
  formatSocketZodError,
  roomTargetSchema,
  sendMessageSchema,
  typingEventSchema,
  type SocketAckCallback,
  type SocketAckResponse,
  type SocketErrorPayload,
} from './chat.schemas';

export interface ChatHandlerOptions {
  cooldownMs?: number;
}

const DEFAULT_SEND_COOLDOWN_MS = 1000;

const extractPayloadAndAck = (
  arg1: unknown,
  arg2?: unknown,
): { payload: unknown; ack: SocketAckCallback | undefined } => {
  if (typeof arg1 === 'function' && arg2 === undefined) {
    return { payload: undefined, ack: arg1 as SocketAckCallback };
  }
  return {
    payload: arg1,
    ack: typeof arg2 === 'function' ? (arg2 as SocketAckCallback) : undefined,
  };
};

const sendAck = <T>(
  ack: SocketAckCallback<T> | undefined,
  response: SocketAckResponse<T>,
): void => {
  if (typeof ack === 'function') {
    ack(response);
  }
};

const respondError = (
  socket: Socket,
  ack: SocketAckCallback | undefined,
  error: SocketErrorPayload,
): void => {
  sendAck(ack, { ok: false, error });
  socket.emit('error', error);
};

export const registerChatHandlers = (
  io: Server,
  socket: Socket,
  options: ChatHandlerOptions = {},
): void => {
  const cooldownMs = options.cooldownMs ?? DEFAULT_SEND_COOLDOWN_MS;

  socket.on('joinRoom', async (rawArg1: unknown, rawArg2?: unknown) => {
    const { payload, ack } = extractPayloadAndAck(rawArg1, rawArg2);

    try {
      const parsed = roomTargetSchema.safeParse(payload);
      if (!parsed.success) {
        respondError(socket, ack, formatSocketZodError(parsed.error));
        return;
      }

      const userId = typeof socket.data.userId === 'string'
        ? socket.data.userId
        : (socket.data.user?.id as string | undefined);

      if (!userId) {
        respondError(socket, ack, {
          code: 'UNAUTHORIZED',
          message: 'Unauthenticated socket connection',
        });
        return;
      }

      const { roomId } = parsed.data;
      const access = await authorizeRoomAccess(userId, roomId);

      if (!access.authorized) {
        respondError(
          socket,
          ack,
          access.reason === 'ROOM_NOT_FOUND'
            ? { code: 'NOT_FOUND', message: 'Room not found' }
            : { code: 'FORBIDDEN', message: 'You are not authorized to join this room' },
        );
        return;
      }

      await socket.join(roomId);
      sendAck(ack, { ok: true, data: { roomId } });
    } catch {
      respondError(socket, ack, {
        code: 'INTERNAL_ERROR',
        message: 'Failed to join room',
      });
    }
  });

  socket.on('leaveRoom', async (rawArg1: unknown, rawArg2?: unknown) => {
    const { payload, ack } = extractPayloadAndAck(rawArg1, rawArg2);

    try {
      const parsed = roomTargetSchema.safeParse(payload);
      if (!parsed.success) {
        respondError(socket, ack, formatSocketZodError(parsed.error));
        return;
      }

      const { roomId } = parsed.data;
      await socket.leave(roomId);
      sendAck(ack, { ok: true, data: { roomId } });
    } catch {
      respondError(socket, ack, {
        code: 'INTERNAL_ERROR',
        message: 'Failed to leave room',
      });
    }
  });

  socket.on('sendMessage', async (rawArg1: unknown, rawArg2?: unknown) => {
    const { payload, ack } = extractPayloadAndAck(rawArg1, rawArg2);

    try {
      const parsed = sendMessageSchema.safeParse(payload);
      if (!parsed.success) {
        respondError(socket, ack, formatSocketZodError(parsed.error));
        return;
      }

      const userId = typeof socket.data.userId === 'string'
        ? socket.data.userId
        : (socket.data.user?.id as string | undefined);

      if (!userId) {
        respondError(socket, ack, {
          code: 'UNAUTHORIZED',
          message: 'Unauthenticated socket connection',
        });
        return;
      }

      const { roomId, content } = parsed.data;
      const access = await authorizeRoomAccess(userId, roomId);

      if (!access.authorized) {
        respondError(
          socket,
          ack,
          access.reason === 'ROOM_NOT_FOUND'
            ? { code: 'NOT_FOUND', message: 'Room not found' }
            : { code: 'FORBIDDEN', message: 'You are not authorized to send messages to this room' },
        );
        return;
      }

      const now = Date.now();
      const lastSentAt = Number(socket.data.lastMessageAt ?? 0);

      if (cooldownMs > 0 && now - lastSentAt < cooldownMs) {
        respondError(socket, ack, {
          code: 'RATE_LIMITED',
          message: 'Esperá un segundo antes de enviar otro mensaje.',
        });
        return;
      }

      // Reservamos el timestamp antes del await para evitar condición de carrera.
      socket.data.lastMessageAt = now;

      const message = await prisma.message.create({
        data: {
          content,
          roomId,
          userId,
        },
        include: { user: { select: { id: true, email: true } } },
      });

      io.to(roomId).emit('newMessage', message);
      sendAck(ack, { ok: true, data: { message } });
    } catch {
      respondError(socket, ack, {
        code: 'INTERNAL_ERROR',
        message: 'Error sending message',
      });
    }
  });

  socket.on('typing', async (rawArg1: unknown, rawArg2?: unknown) => {
    const { payload, ack } = extractPayloadAndAck(rawArg1, rawArg2);

    try {
      const parsed = typingEventSchema.safeParse(payload);
      if (!parsed.success) {
        respondError(socket, ack, formatSocketZodError(parsed.error));
        return;
      }

      const userId = typeof socket.data.userId === 'string'
        ? socket.data.userId
        : (socket.data.user?.id as string | undefined);

      if (!userId) {
        respondError(socket, ack, {
          code: 'UNAUTHORIZED',
          message: 'Unauthenticated socket connection',
        });
        return;
      }

      const { roomId, isTyping } = parsed.data;
      const access = await authorizeRoomAccess(userId, roomId);

      if (!access.authorized) {
        respondError(
          socket,
          ack,
          access.reason === 'ROOM_NOT_FOUND'
            ? { code: 'NOT_FOUND', message: 'Room not found' }
            : { code: 'FORBIDDEN', message: 'You are not authorized to access this room' },
        );
        return;
      }

      socket.to(roomId).emit('userTyping', { roomId, userId, isTyping });
      sendAck(ack, { ok: true });
    } catch {
      respondError(socket, ack, {
        code: 'INTERNAL_ERROR',
        message: 'Failed to process typing event',
      });
    }
  });
};
