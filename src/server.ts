import 'dotenv/config';
import { createServer } from './app';
import { prisma } from './lib/prisma';

const { app, httpServer, io, config } = createServer();

const shutdown = (signal: string): void => {
  console.log(`${signal} received. Shutting down gracefully...`);
  io.removeAllListeners();
  io.close(() => {
    httpServer.close(() => {
      void prisma.$disconnect().finally(() => {
        process.exit(0);
      });
    });
  });
  setTimeout(() => process.exit(1), 10_000).unref();
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

httpServer.listen(config.port, () => {
  console.log(`Server listening on port ${config.port} (${config.nodeEnv})`);
});

export { app, httpServer, io };
