import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { logger, type Logger } from '../lib/logger';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      correlationId?: string;
      log?: Logger;
    }
  }
}

export const requestContextMiddleware = (
  req: Request,
  res: Response,
  next: NextFunction,
): void => {
  const incomingId =
    req.header('x-correlation-id') ?? req.header('x-request-id');
  const correlationId =
    incomingId && incomingId.trim().length > 0 && incomingId.length <= 128
      ? incomingId.trim()
      : crypto.randomUUID();

  req.correlationId = correlationId;
  req.log = logger.child({ correlationId });
  res.setHeader('X-Request-Id', correlationId);

  const startedAt = process.hrtime.bigint();

  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
    const statusCode = res.statusCode;
    const meta = {
      method: req.method,
      path: req.originalUrl,
      statusCode,
      durationMs: Math.round(durationMs * 100) / 100,
      userId: req.user?.id,
    };

    if (statusCode >= 500) {
      req.log?.error('HTTP request failed', meta);
    } else if (statusCode >= 400) {
      req.log?.warn('HTTP request client error', meta);
    } else {
      req.log?.info('HTTP request completed', meta);
    }
  });

  next();
};
