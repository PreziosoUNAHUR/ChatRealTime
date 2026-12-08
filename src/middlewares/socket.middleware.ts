import crypto from 'crypto';
import type { Socket, ExtendedError } from 'socket.io';
import { logger } from '../lib/logger';
import { verifyToken } from '../utils/jwt';

export const socketAuthMiddleware = (
  socket: Socket,
  next: (err?: ExtendedError) => void,
): void => {
  const incomingCorrelationId = socket.handshake.headers['x-correlation-id'];
  const correlationId =
    typeof incomingCorrelationId === 'string' &&
    incomingCorrelationId.trim().length > 0 &&
    incomingCorrelationId.length <= 128
      ? incomingCorrelationId.trim()
      : crypto.randomUUID();

  socket.data.correlationId = correlationId;

  try {
    const authToken = socket.handshake.auth?.token;
    const headerAuth = socket.handshake.headers.authorization;
    const bearerToken =
      typeof headerAuth === 'string' && headerAuth.startsWith('Bearer ')
        ? headerAuth.slice('Bearer '.length).trim()
        : undefined;

    const token = typeof authToken === 'string' ? authToken.trim() : bearerToken;

    if (!token) {
      logger.warn('Socket handshake rejected: missing token', {
        correlationId,
        socketId: socket.id,
      });
      return next(new Error('Authentication error'));
    }

    // verifyToken valida la firma y la expiración con el mismo secreto usado en REST.
    const user = verifyToken(token);
    socket.data.user = user;
    socket.data.userId = user.id;
    socket.data.role = user.role;
    socket.data.log = logger.child({
      correlationId,
      socketId: socket.id,
      userId: user.id,
    });
    next();
  } catch {
    logger.warn('Socket handshake rejected: invalid or expired token', {
      correlationId,
      socketId: socket.id,
    });
    next(new Error('Authentication error'));
  }
};
