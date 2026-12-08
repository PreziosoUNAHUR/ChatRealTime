import http from 'http';
import express, { Application, Request, Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { Server, Socket } from 'socket.io';
import { loadConfig, type AppConfig } from './config/env';
import { prisma } from './lib/prisma';
import { logger, type Logger } from './lib/logger';
import { createAuthRouter } from './routes/auth.routes';
import { createRoomRouter } from './routes/room.routes';
import { createLimiter } from './middlewares/rate-limit.middleware';
import { requestContextMiddleware } from './middlewares/request-context.middleware';
import { errorHandler, notFoundHandler } from './middlewares/error-handler.middleware';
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

const healthHandler = async (_req: Request, res: Response): Promise<void> => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.status(200).json({
      status: 'ok',
      database: 'connected',
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    logger.error('Health check failed: database unreachable', { error });
    res.status(503).json({
      status: 'degraded',
      database: 'disconnected',
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  }
};

export const createServer = (
  overrides: Partial<AppConfig> = {},
): ServerBundle => {
  const config: AppConfig = { ...loadConfig(), ...overrides };
  const corsOptions = createCorsOptions(config.allowedOrigins);

  const app: Application = express();

  app.set('trust proxy', 1);

  // Security headers, request correlation/logging, CORS, and bounded JSON parser.
  app.use(helmet());
  app.use(requestContextMiddleware);
  app.use(cors(corsOptions));
  app.use(express.json({ limit: '16kb' }));

  // Healthcheck endpoints mounted before rate limiters (Cloud Run / Docker probes).
  app.get('/health', healthHandler);
  app.get('/api/health', healthHandler);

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

  app.use(notFoundHandler);
  app.use(errorHandler);

  const httpServer = http.createServer(app);

  const io = new Server(httpServer, {
    cors: corsOptions,
  });

  // Shared JWT authentication middleware for Socket.IO handshake.
  io.use(socketAuthMiddleware);

  io.on('connection', (socket: Socket) => {
    const socketLog =
      (socket.data.log as Logger | undefined) ??
      logger.child({
        correlationId: socket.data.correlationId,
        socketId: socket.id,
        userId: socket.data.userId,
      });

    socketLog.info('Socket connected');

    registerChatHandlers(io, socket, {
      cooldownMs: config.messageCooldownMs,
    });

    socket.once('disconnect', (reason: string) => {
      socketLog.info('Socket disconnected', { reason });
      socket.removeAllListeners();
    });
  });

  return { app, httpServer, io, config };
};
