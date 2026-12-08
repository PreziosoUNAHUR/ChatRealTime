import jwt, { JwtPayload, SignOptions } from 'jsonwebtoken';
import { Role } from '@prisma/client';
import { validateJwtSecret } from '../config/env';

// Fail fast at module load in production if JWT_SECRET is missing or weak.
if (process.env.NODE_ENV === 'production') {
  validateJwtSecret(process.env.JWT_SECRET, 'production');
}

const getJwtSecret = (): string =>
  validateJwtSecret(process.env.JWT_SECRET, process.env.NODE_ENV ?? 'development');

const getJwtExpiresIn = (): NonNullable<SignOptions['expiresIn']> =>
  (process.env.JWT_EXPIRES_IN ?? '1d') as NonNullable<SignOptions['expiresIn']>;

export interface TokenPayload {
  id: string;
  role: Role;
}

export const generateToken = (
  payload: TokenPayload,
  expiresIn: NonNullable<SignOptions['expiresIn']> = getJwtExpiresIn(),
): string => {
  const options: SignOptions = { expiresIn };
  return jwt.sign({ id: payload.id, role: payload.role }, getJwtSecret(), options);
};

// Lanza JsonWebTokenError / TokenExpiredError si el token es inválido o expiró.
export const verifyToken = (token: string): TokenPayload => {
  const decoded = jwt.verify(token, getJwtSecret()) as JwtPayload & Partial<TokenPayload>;

  if (
    typeof decoded.id !== 'string' ||
    decoded.id.length === 0 ||
    (decoded.role !== Role.ADMIN && decoded.role !== Role.USER)
  ) {
    throw new Error('Malformed token payload');
  }

  return { id: decoded.id, role: decoded.role };
};
