import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { prisma } from '../../src/lib/prisma';
import { parseAllowedOrigins, validateJwtSecret } from '../../src/config/env';
import { redactSensitiveData } from '../../src/lib/logger';
import {
  resetDatabase,
  startTestServer,
  type TestServerHandle,
} from '../helpers/test-setup';

describe('REST Auth, Security Hardening & Rate Limiting', () => {
  let server: TestServerHandle;

  beforeAll(async () => {
    server = await startTestServer();
  });

  beforeEach(async () => {
    await resetDatabase();
  });

  afterAll(async () => {
    await server.close();
  });

  it('serves /health with DB connectivity, correlation ID, and Helmet headers', async () => {
    const res = await request(server.app).get('/health');

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.database).toBe('connected');
    expect(res.headers['x-request-id']).toBeTruthy();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('registers a user, hashes password with bcrypt, and logs in with JWT', async () => {
    const email = 'Alice@Example.com';
    const password = 'SuperSecurePassword123!';

    const registerRes = await request(server.app)
      .post('/api/auth/register')
      .send({ email, password });

    expect(registerRes.status).toBe(201);
    expect(registerRes.body.user.email).toBe('alice@example.com');
    expect(registerRes.body.user.role).toBe('USER');
    expect(registerRes.body.user.password).toBeUndefined();

    // Verify password is stored as a real bcrypt hash in PostgreSQL.
    const storedUser = await prisma.user.findUnique({
      where: { email: 'alice@example.com' },
    });
    expect(storedUser).not.toBeNull();
    expect(storedUser!.password).not.toBe(password);
    expect(storedUser!.password).toMatch(/^\$2[aby]\$10\$/);
    expect(await bcrypt.compare(password, storedUser!.password)).toBe(true);

    // Duplicate registration returns 409.
    const duplicateRes = await request(server.app)
      .post('/api/auth/register')
      .send({ email, password });
    expect(duplicateRes.status).toBe(409);

    // Login with wrong password returns 401.
    const badLogin = await request(server.app)
      .post('/api/auth/login')
      .send({ email, password: 'WrongPassword123!' });
    expect(badLogin.status).toBe(401);

    // Login with correct password returns JWT and user profile.
    const loginRes = await request(server.app)
      .post('/api/auth/login')
      .send({ email, password });
    expect(loginRes.status).toBe(200);
    expect(typeof loginRes.body.token).toBe('string');
    expect(loginRes.body.user.id).toBe(storedUser!.id);
    expect(loginRes.body.user.role).toBe('USER');
  });

  it('rejects privilege escalation and extra fields on registration via strict Zod schema', async () => {
    const res = await request(server.app).post('/api/auth/register').send({
      email: 'attacker@example.com',
      password: 'ValidPassword123!',
      role: 'ADMIN',
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('enforces strict rate limiting on auth endpoints', async () => {
    const limitedServer = await startTestServer({
      authRateLimitWindowMs: 60_000,
      authRateLimitMax: 3,
    });

    try {
      for (let i = 0; i < 3; i += 1) {
        const attempt = await request(limitedServer.app)
          .post('/api/auth/login')
          .send({ email: 'nobody@example.com', password: 'wrong-password' });
        expect(attempt.status).toBe(401);
      }

      const blocked = await request(limitedServer.app)
        .post('/api/auth/login')
        .send({ email: 'nobody@example.com', password: 'wrong-password' });

      expect(blocked.status).toBe(429);
      expect(blocked.body.error.code).toBe('RATE_LIMITED');
      expect(blocked.headers['ratelimit']).toBeTruthy();
    } finally {
      await limitedServer.close();
    }
  });

  it('fails fast on missing/weak production JWT_SECRET and missing CORS_ORIGIN', () => {
    expect(() => validateJwtSecret(undefined, 'production')).toThrow(
      /JWT_SECRET is required/i,
    );
    expect(() => validateJwtSecret('short', 'production')).toThrow(
      /too weak for production/i,
    );
    expect(() =>
      validateJwtSecret('replace-with-a-long-random-secret', 'production'),
    ).toThrow(/too weak for production/i);
    expect(
      validateJwtSecret('a-very-strong-random-production-secret-key-64chars!', 'production'),
    ).toBe('a-very-strong-random-production-secret-key-64chars!');

    expect(() => parseAllowedOrigins(undefined, 'production')).toThrow(
      /CORS_ORIGIN/i,
    );
    expect(
      parseAllowedOrigins('https://app.example.com, https://admin.example.com', 'production'),
    ).toEqual(['https://app.example.com', 'https://admin.example.com']);
  });

  it('redacts secrets and JWT tokens in structured log metadata', () => {
    const sanitized = redactSensitiveData({
      email: 'user@example.com',
      password: 'my-plain-password',
      authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJpZCI6IjEifQ.signature123',
      nested: {
        jwtSecret: 'super-secret',
        note: 'Header was Bearer eyJhbGciOiJIUzI1NiJ9.eyJpZCI6IjEifQ.signature123',
      },
    }) as Record<string, unknown>;

    expect(sanitized.email).toBe('user@example.com');
    expect(sanitized.password).toBe('[REDACTED]');
    expect(sanitized.authorization).toBe('[REDACTED]');
    const nested = sanitized.nested as Record<string, unknown>;
    expect(nested.jwtSecret).toBe('[REDACTED]');
    expect(nested.note).toBe('Header was [REDACTED]');
  });

  afterEach(async () => {
    await resetDatabase();
  });
});
