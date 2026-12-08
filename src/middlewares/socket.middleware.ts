import type { Socket, ExtendedError } from 'socket.io';
import { verifyToken } from '../utils/jwt';

export const socketAuthMiddleware = (
  socket: Socket,
  next: (err?: ExtendedError) => void,
): void => {
  try {
    const authToken = socket.handshake.auth?.token;
    const headerAuth = socket.handshake.headers.authorization;
    const bearerToken =
      typeof headerAuth === 'string' && headerAuth.startsWith('Bearer ')
        ? headerAuth.slice('Bearer '.length).trim()
        : undefined;

    const token = typeof authToken === 'string' ? authToken.trim() : bearerToken;

    if (!token) {
      return next(new Error('Authentication error'));
    }

    // verifyToken valida la firma y la expiración con el mismo secreto usado en REST.
    const user = verifyToken(token);
    socket.data.user = user;
    socket.data.userId = user.id;
    socket.data.role = user.role;
    next();
  } catch {
    next(new Error('Authentication error'));
  }
};
