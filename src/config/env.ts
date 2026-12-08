import type { SignOptions } from 'jsonwebtoken';

const WEAK_JWT_SECRETS = new Set([
  'secret',
  'changeme',
  'dev-secret',
  'development-secret',
  'insecure-development-secret',
  'replace-with-a-long-random-secret',
  'supersecret',
  'jwt-secret',
  'test-secret',
]);

const MIN_PRODUCTION_JWT_SECRET_LENGTH = 32;
const DEV_FALLBACK_JWT_SECRET = 'insecure-development-secret';
const DEV_FALLBACK_ORIGINS = ['http://localhost:5173'];

export const parseAllowedOrigins = (
  rawOrigins: string | undefined,
  nodeEnv: string,
): string[] => {
  const parsed = (rawOrigins ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);

  if (parsed.length > 0) {
    return parsed;
  }

  if (nodeEnv === 'production') {
    throw new Error(
      'CORS_ORIGIN (or CLIENT_URL) must be configured in production with one or more allowed origins',
    );
  }

  return [...DEV_FALLBACK_ORIGINS];
};

export const validateJwtSecret = (
  rawSecret: string | undefined,
  nodeEnv: string,
): string => {
  const secret = rawSecret?.trim();

  if (nodeEnv === 'production') {
    if (!secret) {
      throw new Error('JWT_SECRET is required in production');
    }

    if (
      secret.length < MIN_PRODUCTION_JWT_SECRET_LENGTH ||
      WEAK_JWT_SECRETS.has(secret.toLowerCase())
    ) {
      throw new Error(
        `JWT_SECRET is too weak for production (must be at least ${MIN_PRODUCTION_JWT_SECRET_LENGTH} characters and not a default placeholder)`,
      );
    }

    return secret;
  }

  return secret && secret.length > 0 ? secret : DEV_FALLBACK_JWT_SECRET;
};

const parsePositiveInt = (raw: string | undefined, fallback: number): number => {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

export interface AppConfig {
  nodeEnv: string;
  port: number;
  allowedOrigins: string[];
  jwtSecret: string;
  jwtExpiresIn: NonNullable<SignOptions['expiresIn']>;
  apiRateLimitWindowMs: number;
  apiRateLimitMax: number;
  authRateLimitWindowMs: number;
  authRateLimitMax: number;
  createRoomRateLimitWindowMs: number;
  createRoomRateLimitMax: number;
  messageCooldownMs: number;
}

export const loadConfig = (env: NodeJS.ProcessEnv = process.env): AppConfig => {
  const nodeEnv = env.NODE_ENV ?? 'development';
  const rawOrigins = env.CORS_ORIGIN ?? env.CLIENT_URL ?? env.CLIENT_ORIGIN;

  return {
    nodeEnv,
    port: parsePositiveInt(env.PORT, 3000),
    allowedOrigins: parseAllowedOrigins(rawOrigins, nodeEnv),
    jwtSecret: validateJwtSecret(env.JWT_SECRET, nodeEnv),
    jwtExpiresIn: (env.JWT_EXPIRES_IN ?? '1d') as NonNullable<SignOptions['expiresIn']>,
    apiRateLimitWindowMs: parsePositiveInt(env.API_RATE_LIMIT_WINDOW_MS, 15 * 60 * 1000),
    apiRateLimitMax: parsePositiveInt(env.API_RATE_LIMIT_MAX, 300),
    authRateLimitWindowMs: parsePositiveInt(env.AUTH_RATE_LIMIT_WINDOW_MS, 15 * 60 * 1000),
    authRateLimitMax: parsePositiveInt(env.AUTH_RATE_LIMIT_MAX, 20),
    createRoomRateLimitWindowMs: parsePositiveInt(env.CREATE_ROOM_RATE_LIMIT_WINDOW_MS, 60 * 1000),
    createRoomRateLimitMax: parsePositiveInt(env.CREATE_ROOM_RATE_LIMIT_MAX, 10),
    messageCooldownMs: parsePositiveInt(env.MESSAGE_COOLDOWN_MS, 1000),
  };
};
