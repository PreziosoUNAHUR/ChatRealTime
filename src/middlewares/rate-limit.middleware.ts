import rateLimit, { type RateLimitRequestHandler } from 'express-rate-limit';

export interface RateLimitConfig {
  windowMs: number;
  limit: number;
  message: string;
}

export const createLimiter = (config: RateLimitConfig): RateLimitRequestHandler =>
  rateLimit({
    windowMs: config.windowMs,
    limit: config.limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: {
      error: {
        code: 'RATE_LIMITED',
        message: config.message,
      },
      message: config.message,
    },
  });
