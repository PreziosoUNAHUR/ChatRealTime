export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

const SENSITIVE_KEY_PATTERN =
  /password|secret|token|authorization|cookie|jwt|apikey|api_key|database_url|credential/i;

const BEARER_OR_JWT_PATTERN =
  /(Bearer\s+[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+|eyJ[A-Za-z0-9\-_]+\.eyJ[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+)/g;

const REDACTED = '[REDACTED]';

const resolveLogLevel = (): LogLevel => {
  const raw = (process.env.LOG_LEVEL ?? '').toLowerCase();
  if (raw === 'debug' || raw === 'info' || raw === 'warn' || raw === 'error' || raw === 'silent') {
    return raw;
  }
  return process.env.NODE_ENV === 'test' ? 'silent' : 'info';
};

export const redactSensitiveData = (value: unknown, depth = 0): unknown => {
  if (depth > 8) return '[MAX_DEPTH]';

  if (typeof value === 'string') {
    return value.replace(BEARER_OR_JWT_PATTERN, REDACTED);
  }

  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message.replace(BEARER_OR_JWT_PATTERN, REDACTED),
      ...(process.env.NODE_ENV !== 'production' && value.stack
        ? { stack: value.stack }
        : {}),
    };
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveData(item, depth + 1));
  }

  const sanitized: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      sanitized[key] = REDACTED;
    } else {
      sanitized[key] = redactSensitiveData(entry, depth + 1);
    }
  }
  return sanitized;
};

export interface Logger {
  debug: (msg: string, meta?: Record<string, unknown>) => void;
  info: (msg: string, meta?: Record<string, unknown>) => void;
  warn: (msg: string, meta?: Record<string, unknown>) => void;
  error: (msg: string, meta?: Record<string, unknown>) => void;
  child: (bindings: Record<string, unknown>) => Logger;
}

const createLogger = (baseBindings: Record<string, unknown> = {}): Logger => {
  const write = (
    level: Exclude<LogLevel, 'silent'>,
    msg: string,
    meta?: Record<string, unknown>,
  ): void => {
    const threshold = resolveLogLevel();
    if (LEVEL_PRIORITY[level] < LEVEL_PRIORITY[threshold]) {
      return;
    }

    const record = redactSensitiveData({
      timestamp: new Date().toISOString(),
      level,
      service: 'chatrealtime-server',
      ...baseBindings,
      ...(meta ?? {}),
      msg,
    });

    const line = `${JSON.stringify(record)}\n`;
    if (level === 'error' || level === 'warn') {
      process.stderr.write(line);
    } else {
      process.stdout.write(line);
    }
  };

  return {
    debug: (msg, meta) => write('debug', msg, meta),
    info: (msg, meta) => write('info', msg, meta),
    warn: (msg, meta) => write('warn', msg, meta),
    error: (msg, meta) => write('error', msg, meta),
    child: (bindings) => createLogger({ ...baseBindings, ...bindings }),
  };
};

export const logger: Logger = createLogger();
