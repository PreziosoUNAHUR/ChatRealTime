import { NextFunction, Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { HttpError } from '../lib/http-error';
import { generateToken } from '../utils/jwt';

const SALT_ROUNDS = 10;
const MIN_PASSWORD_LENGTH = 8;

const emailSchema = z
  .string({ error: 'A valid email is required' })
  .trim()
  .toLowerCase()
  .email('A valid email is required');

const registerSchema = z.strictObject({
  email: emailSchema,
  password: z
    .string({
      error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters`,
    })
    .min(
      MIN_PASSWORD_LENGTH,
      `Password must be at least ${MIN_PASSWORD_LENGTH} characters`,
    )
    .max(128, 'Password cannot exceed 128 characters'),
});

const loginSchema = z.strictObject({
  email: emailSchema,
  password: z
    .string({ error: 'Email and password are required' })
    .min(1, 'Email and password are required'),
});

export const register = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      next(parsed.error);
      return;
    }

    const { email, password } = parsed.data;
    const hashedPassword = await bcrypt.hash(password, SALT_ROUNDS);

    // El rol nunca se toma del body: evita escalada de privilegios (default USER).
    const user = await prisma.user.create({
      data: { email, password: hashedPassword },
      select: { id: true, email: true, role: true, createdAt: true },
    });

    req.log?.info('User registered', { userId: user.id });
    res.status(201).json({ user });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      next(new HttpError(409, 'EMAIL_EXISTS', 'Email already registered'));
      return;
    }
    next(error);
  }
};

export const login = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      next(parsed.error);
      return;
    }

    const { email, password } = parsed.data;
    const user = await prisma.user.findUnique({ where: { email } });

    // Mensaje genérico para no revelar si el email existe.
    const isValid = user ? await bcrypt.compare(password, user.password) : false;

    if (!user || !isValid) {
      throw new HttpError(401, 'INVALID_CREDENTIALS', 'Invalid credentials');
    }

    const token = generateToken({ id: user.id, role: user.role });

    req.log?.info('User logged in', { userId: user.id });
    res.status(200).json({
      token,
      user: { id: user.id, email: user.email, role: user.role },
    });
  } catch (error) {
    next(error);
  }
};
