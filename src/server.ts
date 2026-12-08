import 'dotenv/config';
import { createServer } from './app';
import { logger } from './lib/logger';
import { prisma } from './lib/prisma';

const { app, httpServer, io, config } = createServer();

const shutdown = (signal: string): void => {
  logger.info('Shutdown signal received', { signal });
  io.removeAllListeners();
  io.close(() => {
    httpServer.close(() => {
      void prisma.$disconnect().finally(() => {
        logger.info('Server shut down cleanly');
        process.exit(0);
      });
    });
  });
  setTimeout(() => {
    logger.error('Forced shutdown after timeout');
    process.exit(1);
  }, 10_000).unref();
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

httpServer.listen(config.port, () => {
  logger.info('Server listening', {
    port: config.port,
    nodeEnv: config.nodeEnv,
    allowedOrigins: config.allowedOrigins,
  });
});

export { app, httpServer, io };
