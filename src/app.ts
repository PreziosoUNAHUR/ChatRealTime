import http from 'http';
import express, { Application } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { Server, Socket } from 'socket.io';
import { loadConfig, type AppConfig } from './config/env';
import { createAuthRouter } from './routes/auth.routes';
import { createRoomRouter } from './routes/room.routes';
import { createLimiter } from './middlewares/rate-limit.middleware';
import { socketAuthMiddleware } from './middlewares/socket.middleware';
import { registerChatHandlers } from './sockets/chat.socket';

export interface ServerBundle {
  app: Application;
  httpServer: http.Server;
  io: Server;
  config: AppConfig;
}

const createCorsOptions = (allowedOrigins: string[]): cors.CorsOptions => ({
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
      return;
    }
    callback(new Error('Origin not allowed by CORS'));
  },
  credentials: true,
});

export const createServer = (
  overrides: Partial<AppConfig> = {},
): ServerBundle => {
  const config: AppConfig = { ...loadConfig(), ...overrides };
  const corsOptions = createCorsOptions(config.allowedOrigins);

  const app: Application = express();

  app.set('trust proxy', 1);

  // Security headers, CORS, and bounded JSON body parser.
  app.use(helmet());
  app.use(cors(corsOptions));
  app.use(express.json({ limit: '16kb' }));

  const generalApiLimiter = createLimiter({
    windowMs: config.apiRateLimitWindowMs,
    limit: config.apiRateLimitMax,
    message: 'Too many requests. Please try again later.',
  });

  const authRateLimiter = createLimiter({
    windowMs: config.authRateLimitWindowMs,
    limit: config.authRateLimitMax,
    message: 'Too many authentication attempts. Please try again later.',
  });

  app.use('/api', generalApiLimiter);
  app.use('/api/auth', authRateLimiter, createAuthRouter());
  app.use(
    '/api/rooms',
    createRoomRouter({
      createRoomWindowMs: config.createRoomRateLimitWindowMs,
      createRoomMax: config.createRoomRateLimitMax,
    }),
  );

  const httpServer = http.createServer(app);

  const io = new Server(httpServer, {
    cors: corsOptions,
  });

  // Shared JWT authentication middleware for Socket.IO handshake.
  io.use(socketAuthMiddleware);

  io.on('connection', (socket: Socket) => {
    console.log(
      `Socket connected: ${socket.id} | User ID: ${String(socket.data.userId ?? socket.data.user?.id ?? 'unknown')}`,
    );

    registerChatHandlers(io, socket, {
      cooldownMs: config.messageCooldownMs,
    });

    socket.once('disconnect', (reason: string) => {
      console.log(`Socket disconnected: ${socket.id} (${reason})`);
      socket.removeAllListeners();
    });
  });

  return { app, httpServer, io, config };
};
