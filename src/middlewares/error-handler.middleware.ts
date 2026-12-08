import type { NextFunction, Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { HttpError } from '../lib/http-error';
import { logger } from '../lib/logger';

export const notFoundHandler = (req: Request, res: Response): void => {
  res.status(404).json({
    message: `Route ${req.method} ${req.originalUrl} not found`,
    error: {
      code: 'NOT_FOUND',
      message: `Route ${req.method} ${req.originalUrl} not found`,
      correlationId: req.correlationId,
    },
  });
};

export const errorHandler = (
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction,
): void => {
  const log = req.log ?? logger;
  const correlationId = req.correlationId;

  if (err instanceof HttpError) {
    res.status(err.statusCode).json({
      message: err.message,
      ...(err.details ? { errors: err.details } : {}),
      error: {
        code: err.code,
        message: err.message,
        ...(err.details ? { details: err.details } : {}),
        correlationId,
      },
    });
    return;
  }

  if (err instanceof z.ZodError) {
    const details = err.issues.map((issue) => ({
      field: issue.path.join('.'),
      message: issue.message,
    }));
    const message = details[0]?.message ?? 'Invalid request payload';
    res.status(400).json({
      message,
      errors: details,
      error: {
        code: 'VALIDATION_ERROR',
        message,
        details,
        correlationId,
      },
    });
    return;
  }

  if (
    err instanceof SyntaxError &&
    'status' in err &&
    (err as { status?: number }).status === 400
  ) {
    res.status(400).json({
      message: 'Malformed JSON request body',
      error: {
        code: 'INVALID_JSON',
        message: 'Malformed JSON request body',
        correlationId,
      },
    });
    return;
  }

  if (err instanceof Error && err.message === 'Origin not allowed by CORS') {
    res.status(403).json({
      message: 'Origin not allowed by CORS',
      error: {
        code: 'CORS_FORBIDDEN',
        message: 'Origin not allowed by CORS',
        correlationId,
      },
    });
    return;
  }

  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2002') {
      res.status(409).json({
        message: 'Resource already exists',
        error: { code: 'CONFLICT', message: 'Resource already exists', correlationId },
      });
      return;
    }
    if (err.code === 'P2025') {
      res.status(404).json({
        message: 'Resource not found',
        error: { code: 'NOT_FOUND', message: 'Resource not found', correlationId },
      });
      return;
    }
    if (err.code === 'P2003') {
      res.status(400).json({
        message: 'Referenced resource does not exist',
        error: {
          code: 'INVALID_REFERENCE',
          message: 'Referenced resource does not exist',
          correlationId,
        },
      });
      return;
    }
  }

  log.error('Unhandled HTTP error', {
    err,
    method: req.method,
    path: req.originalUrl,
    userId: req.user?.id,
  });

  res.status(500).json({
    message: 'Internal server error',
    error: {
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
      correlationId,
    },
  });
};
